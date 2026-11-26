const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
const PORT = Number(process.env.PORT || 3000);
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const RETENTION_MS = 30 * 60 * 1000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(DATA_DIR, 'uploads'));
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const IS_PROD = process.env.NODE_ENV === 'production';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const uploadLimiter = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false });
const messageLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 12).replace(/[^.a-zA-Z0-9]/g, '');
    cb(null, `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: MAX_FILE_SIZE, files: 1 } });

// AirForShare-style behavior: no user-facing rooms or codes. Devices are grouped
// by the public IP seen by the server. On a self-hosted LAN, private IPv4 /24 is used.
function clientIpFromRequest(req) { return normalizeIp(req.ip || req.socket.remoteAddress); }
function normalizeIp(raw) {
  let ip = String(raw || '').split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}
function isPrivateV4(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip);
}
function networkKey(ip) {
  ip = normalizeIp(ip);
  if (isPrivateV4(ip)) {
    const parts = ip.split('.');
    if (parts.length === 4) ip = parts.slice(0, 3).join('.');
  }
  return crypto.createHash('sha256').update(ip || 'unknown').digest('hex').slice(0, 32);
}
function socketClientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  return normalizeIp(forwarded || socket.handshake.address);
}
const channel = key => `network:${key}`;
const filesByNetwork = new Map();
const messagesByNetwork = new Map();
const socketsByNetwork = new Map();

function loadData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const [k, v] of Object.entries(parsed.files || {})) filesByNetwork.set(k, v);
    for (const [k, v] of Object.entries(parsed.messages || {})) messagesByNetwork.set(k, v);
  } catch (e) { if (e.code !== 'ENOENT') console.error('Could not read metadata:', e.message); }
}
let saveQueue = Promise.resolve();
function saveData() {
  const snapshot = JSON.stringify({ files: Object.fromEntries(filesByNetwork), messages: Object.fromEntries(messagesByNetwork) });
  saveQueue = saveQueue.then(async () => {
    const tmp = `${DATA_FILE}.tmp`;
    await fs.promises.writeFile(tmp, snapshot, 'utf8');
    await fs.promises.rename(tmp, DATA_FILE);
  }).catch(err => console.error('Could not save metadata:', err.message));
  return saveQueue;
}
function publicFile(file) {
  const { filename, networkKey: _networkKey, ...safe } = file;
  return safe;
}
function pruneExpired() {
  const cutoff = Date.now() - RETENTION_MS;
  for (const [key, list] of filesByNetwork) {
    const keep = list.filter(file => {
      if (file.createdAt >= cutoff) return true;
      fs.unlink(path.join(UPLOAD_DIR, path.basename(file.filename)), () => {});
      return false;
    });
    if (keep.length) filesByNetwork.set(key, keep); else filesByNetwork.delete(key);
  }
  for (const [key, list] of messagesByNetwork) {
    const keep = list.filter(message => message.createdAt >= cutoff);
    if (keep.length) messagesByNetwork.set(key, keep); else messagesByNetwork.delete(key);
  }
  saveData();
}
loadData();
pruneExpired();
setInterval(pruneExpired, 60_000).unref();

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
function adminCookieValue() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + 8 * 60 * 60 * 1000, nonce: crypto.randomBytes(12).toString('hex') })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
function isAdmin(req) {
  if (!SESSION_SECRET) return false;
  const raw = req.headers.cookie || '';
  const match = raw.match(/(?:^|;\s*)dfs_admin=([^;]+)/);
  if (!match) return false;
  const [payload, signature] = decodeURIComponent(match[1]).split('.');
  if (!payload || !signature) return false;
  const supplied = Buffer.from(signature); const expected = Buffer.from(sign(payload));
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Owner login required.' });
  next();
}

// Optional visitor accounts. Passwords are stored as scrypt hashes; raw passwords
// are never written to disk. Account sessions are signed and held in httpOnly cookies.
const usersById = new Map();
const usersByName = new Map();
function loadUsers() {
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    for (const user of users) {
      usersById.set(user.id, user);
      usersByName.set(user.username.toLowerCase(), user.id);
    }
  } catch (err) { if (err.code !== 'ENOENT') console.error('Could not read accounts:', err.message); }
}
let userSaveQueue = Promise.resolve();
function saveUsers() {
  const snapshot = JSON.stringify([...usersById.values()], null, 2);
  userSaveQueue = userSaveQueue.then(async () => {
    const tmp = `${USERS_FILE}.tmp`;
    await fs.promises.writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmp, USERS_FILE);
  }).catch(err => console.error('Could not save accounts:', err.message));
  return userSaveQueue;
}
function makeUserToken(userId) {
  const payload = Buffer.from(JSON.stringify({ sub: userId, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
function userFromToken(token) {
  if (!SESSION_SECRET || !token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const supplied = Buffer.from(signature);
  const expected = Buffer.from(sign(payload));
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.sub || data.exp <= Date.now()) return null;
    return usersById.get(data.sub) || null;
  } catch { return null; }
}
function getCookie(req, name) {
  const match = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return match ? decodeURIComponent(match[1]) : '';
}
function currentUser(req) { return userFromToken(getCookie(req, 'dfs_user')); }
function setUserCookie(res, user) {
  res.cookie('dfs_user', makeUserToken(user.id), {
    httpOnly: true, secure: IS_PROD, sameSite: 'lax', path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
}
function safeUser(user) { return user ? { id: user.id, username: user.username, createdAt: user.createdAt } : null; }
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function passwordMatches(password, user) {
  const actual = Buffer.from(hashPassword(password, user.salt), 'hex');
  const expected = Buffer.from(user.passwordHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
loadUsers();

io.on('connection', socket => {
  const key = networkKey(socketClientIp(socket));
  const cookieHeader = socket.handshake.headers.cookie || '';
  const userCookie = (cookieHeader.match(/(?:^|;\\s*)dfs_user=([^;]+)/) || [])[1] || '';
  socket.data.user = userFromToken(decodeURIComponent(userCookie));
  socket.data.networkKey = key;
  socket.join(channel(key));
  socketsByNetwork.set(key, (socketsByNetwork.get(key) || 0) + 1);
  socket.emit('initial-state', {
    files: (filesByNetwork.get(key) || []).map(publicFile),
    messages: messagesByNetwork.get(key) || []
  });
  io.to(channel(key)).emit('network-count', socketsByNetwork.get(key));

  socket.on('refresh-identity', () => {
    const cookieHeader = socket.handshake.headers.cookie || '';
    const userCookie = (cookieHeader.match(/(?:^|;\\s*)dfs_user=([^;]+)/) || [])[1] || '';
    socket.data.user = userFromToken(decodeURIComponent(userCookie));
  });
  socket.on('send-message', (payload, callback) => {
    const text = String(payload?.text || '').trim();
    if (!text || text.length > 2000) return callback?.({ ok: false, error: 'Message must be 1–2,000 characters.' });
    const message = { id: crypto.randomUUID(), text, sender: socket.data.user ? socket.data.user.username : 'Guest', createdAt: Date.now() };
    const list = messagesByNetwork.get(key) || [];
    messagesByNetwork.set(key, [...list, message].slice(-200));
    saveData();
    io.to(channel(key)).emit('new-message', message);
    callback?.({ ok: true });
  });
  socket.on('disconnect', () => {
    const count = Math.max(0, (socketsByNetwork.get(key) || 1) - 1);
    if (count) socketsByNetwork.set(key, count); else socketsByNetwork.delete(key);
    io.to(channel(key)).emit('network-count', count);
  });
});

app.post('/api/upload', uploadLimiter, (req, res) => {
  upload.single('file')(req, res, err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File exceeds the 100 MB limit.' : err.message });
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });
    const key = networkKey(clientIpFromRequest(req));
    const file = {
      id: path.basename(req.file.filename), filename: path.basename(req.file.filename),
      originalName: path.basename(req.file.originalname).slice(0, 180), size: req.file.size,
      createdAt: Date.now(), url: `/download/${encodeURIComponent(path.basename(req.file.filename))}`,
      sharedBy: currentUser(req)?.username || 'Guest'
    };
    const list = filesByNetwork.get(key) || [];
    filesByNetwork.set(key, [...list, file].slice(-100));
    saveData();
    io.to(channel(key)).emit('new-file', publicFile(file));
    res.json({ ok: true, file: publicFile(file) });
  });
});
app.get('/download/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const key = networkKey(clientIpFromRequest(req));
  const file = (filesByNetwork.get(key) || []).find(item => item.filename === filename);
  if (!file) return res.status(404).send('File not found or unavailable on this detected network.');
  const fullPath = path.join(UPLOAD_DIR, filename);
  if (!fs.existsSync(fullPath)) return res.status(404).send('File not found.');
  res.download(fullPath, file.originalName);
});

// Optional visitor account API. Guests can still share without registering.
app.get('/api/auth/me', (req, res) => res.json({ user: safeUser(currentUser(req)) }));
app.post('/api/auth/register', loginLimiter, async (req, res) => {
  if (!SESSION_SECRET) return res.status(503).json({ error: 'Account sign-in is not configured on this server.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Choose a username with 3–20 letters, numbers or underscores.' });
  }
  if (password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be 10–128 characters long.' });
  }
  if (usersByName.has(username.toLowerCase())) return res.status(409).json({ error: 'That username is already taken.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: crypto.randomUUID(), username, salt,
    passwordHash: hashPassword(password, salt), createdAt: Date.now()
  };
  usersById.set(user.id, user);
  usersByName.set(username.toLowerCase(), user.id);
  await saveUsers();
  setUserCookie(res, user);
  res.status(201).json({ ok: true, user: safeUser(user) });
});
app.post('/api/auth/login', loginLimiter, (req, res) => {
  if (!SESSION_SECRET) return res.status(503).json({ error: 'Account sign-in is not configured on this server.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const id = usersByName.get(username.toLowerCase());
  const user = id ? usersById.get(id) : null;
  if (!user || !passwordMatches(password, user)) return res.status(401).json({ error: 'Username or password is incorrect.' });
  setUserCookie(res, user);
  res.json({ ok: true, user: safeUser(user) });
});
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('dfs_user', { httpOnly: true, secure: IS_PROD, sameSite: 'lax', path: '/' });
  res.json({ ok: true });
});

// Owner API: configure ADMIN_PASSWORD and SESSION_SECRET as environment variables.
app.post('/api/admin/login', loginLimiter, (req, res) => {
  if (!ADMIN_PASSWORD || !SESSION_SECRET) return res.status(503).json({ error: 'Owner access is not configured on the server.' });
  const supplied = String(req.body?.password || '');
  const a = Buffer.from(supplied); const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Incorrect owner password.' });
  res.cookie('dfs_admin', adminCookieValue(), { httpOnly: true, secure: IS_PROD, sameSite: 'strict', path: '/', maxAge: 8 * 60 * 60 * 1000 });
  res.json({ ok: true });
});
app.post('/api/admin/logout', requireAdmin, (_req, res) => {
  res.clearCookie('dfs_admin', { httpOnly: true, secure: IS_PROD, sameSite: 'strict', path: '/' });
  res.json({ ok: true });
});
app.get('/api/admin/overview', requireAdmin, (_req, res) => {
  const now = Date.now();
  const files = [...filesByNetwork.entries()].flatMap(([key, list]) => list.map(file => ({ ...publicFile(file), network: key.slice(0, 8) })));
  const messages = [...messagesByNetwork.entries()].flatMap(([key, list]) => list.map(message => ({ ...message, network: key.slice(0, 8) })));
  res.json({
    networks: new Set([...filesByNetwork.keys(), ...messagesByNetwork.keys()]).size,
    connectedDevices: [...socketsByNetwork.values()].reduce((a, b) => a + b, 0),
    files: files.length, messages: messages.length,
    storageBytes: files.reduce((sum, file) => sum + file.size, 0),
    expiresInMinutes: Math.ceil(RETENTION_MS / 60000),
    recentFiles: files.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100),
    recentMessages: messages.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100),
    serverTime: now
  });
});
app.delete('/api/admin/files/:id', requireAdmin, (req, res) => {
  const id = path.basename(req.params.id);
  let found = false;
  for (const [key, list] of filesByNetwork) {
    const next = list.filter(file => { if (file.id === id) { found = true; fs.unlink(path.join(UPLOAD_DIR, file.filename), () => {}); return false; } return true; });
    if (next.length) filesByNetwork.set(key, next); else filesByNetwork.delete(key);
  }
  if (!found) return res.status(404).json({ error: 'File not found.' });
  saveData(); res.json({ ok: true });
});
app.delete('/api/admin/messages/:id', requireAdmin, (req, res) => {
  const id = String(req.params.id);
  let found = false;
  for (const [key, list] of messagesByNetwork) {
    const next = list.filter(message => { if (message.id === id) { found = true; return false; } return true; });
    if (next.length) messagesByNetwork.set(key, next); else messagesByNetwork.delete(key);
    if (found) io.to(channel(key)).emit('message-removed', id);
  }
  if (!found) return res.status(404).json({ error: 'Message not found.' });
  saveData(); res.json({ ok: true });
});
app.get('/health', (_req, res) => res.json({ ok: true, app: 'DragForShare', sharing: 'automatic-network-grouping' }));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Unexpected server error.' }); });
server.listen(PORT, '0.0.0.0', () => console.log(`DragForShare listening on port ${PORT}`));
