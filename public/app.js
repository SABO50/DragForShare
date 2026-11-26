const socket = io();
const $ = (id) => document.getElementById(id);
let toastTimer;
let authMode = 'login';
let currentUser = null;

function notify(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}
function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024*1024) return `${(bytes/1024).toFixed(1)} KB`;
  return `${(bytes/(1024*1024)).toFixed(1)} MB`;
}
function updateAuthUI(user, reconnectSocket = false) {
  currentUser = user || null;
  $('guestActions').hidden = !!currentUser;
  $('userActions').hidden = !currentUser;
  if (currentUser) {
    $('signedInName').textContent = currentUser.username;
    $('userAvatar').textContent = currentUser.username.slice(0,1).toUpperCase();
  }
  if (reconnectSocket) { socket.disconnect(); socket.connect(); }
  else socket.emit('refresh-identity');
}
function updateFileCount() {
  const count = $('fileList').querySelectorAll('.file-item').length;
  $('fileCount').textContent = `${count} ${count === 1 ? 'file' : 'files'}`;
}
function addFile(file) {
  if (!file || document.querySelector(`[data-file-id="${CSS.escape(file.id)}"]`)) return;
  const row = document.createElement('div');
  row.className = 'file-item';
  row.dataset.fileId = file.id;
  const symbol = document.createElement('div');
  symbol.className = 'file-symbol';
  symbol.textContent = '↧';
  const info = document.createElement('div');
  info.className = 'file-info';
  const name = document.createElement('div');
  name.className = 'file-name';
  name.textContent = file.originalName;
  const size = document.createElement('div');
  size.className = 'file-size';
  size.textContent = `${humanSize(file.size)} · ${file.sharedBy || 'Guest'} · ${new Date(file.createdAt).toLocaleTimeString()}`;
  info.append(name,size);
  const link = document.createElement('a');
  link.className = 'download-link';
  link.href = file.url;
  link.textContent = 'Download';
  link.setAttribute('download', file.originalName);
  link.rel = 'noopener';
  row.append(symbol,info,link);
  if ($('fileList').classList.contains('empty-state')) $('fileList').replaceChildren();
  $('fileList').prepend(row);
  $('fileList').classList.remove('empty-state');
  updateFileCount();
}
function addMessage(message) {
  if (!message || document.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`)) return;
  const item = document.createElement('div');
  item.className = 'message-item';
  item.dataset.messageId = message.id;
  const body = document.createElement('div');
  body.className = 'message-text';
  body.textContent = message.text;
  const time = document.createElement('div');
  time.className = 'message-time';
  time.textContent = `${message.sender || 'Guest'} · ${new Date(message.createdAt).toLocaleTimeString()}`;
  item.append(body,time);
  if ($('messageList').classList.contains('empty-state')) $('messageList').replaceChildren();
  $('messageList').prepend(item);
  $('messageList').classList.remove('empty-state');
}
async function uploadFiles(files) {
  const selected = Array.from(files || []);
  for (const file of selected) {
    if (file.size > 100*1024*1024) { notify(`${file.name} is larger than 100 MB.`); continue; }
    const data = new FormData();
    data.append('file', file);
    $('uploadStatus').textContent = `Uploading ${file.name}…`;
    try {
      const response = await fetch('/api/upload', {method:'POST', body:data, credentials:'same-origin'});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Upload failed');
      $('uploadStatus').textContent = `Uploaded ${file.name}`;
      if (result.file) addFile(result.file);
    } catch (error) {
      $('uploadStatus').textContent = error.message;
      notify(error.message);
    }
  }
  $('fileInput').value = '';
}
function openAuth(mode) {
  setAuthMode(mode);
  $('authModal').hidden = false;
  $('authUsername').focus();
}
function closeAuth() {
  $('authModal').hidden = true;
  $('authError').textContent = '';
  $('authForm').reset();
}
function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === 'register';
  $('authTitle').textContent = registering ? 'Create your account.' : 'Welcome back.';
  $('authDescription').textContent = registering
    ? 'Set up an optional account. Guest sharing will always remain available.'
    : 'Log in to your DragForShare account. You can also continue sharing as a guest.';
  $('authSubmit').textContent = registering ? 'Create account' : 'Log in';
  $('loginTab').classList.toggle('active', !registering);
  $('registerTab').classList.toggle('active', registering);
  $('authPassword').autocomplete = registering ? 'new-password' : 'current-password';
  $('authError').textContent = '';
}

socket.on('connect', () => {
  $('connectionStatus').textContent = 'Connected';
  $('connectionDot').parentElement.classList.remove('offline');
  socket.emit('refresh-identity');
});
socket.on('disconnect', () => {
  $('connectionStatus').textContent = 'Reconnecting';
  $('connectionDot').parentElement.classList.add('offline');
});
socket.on('network-count', (count) => $('deviceCount').textContent = count);
socket.on('initial-state', (state) => {
  $('fileList').replaceChildren();
  $('messageList').replaceChildren();
  (state.files || []).forEach(addFile);
  (state.messages || []).forEach(addMessage);
  if (!(state.files || []).length) {
    $('fileList').classList.add('empty-state');
    $('fileList').innerHTML = '<div class="empty-icon">↥</div><strong>Nothing shared yet</strong><span>Files shared on this network will show up here.</span>';
  }
  if (!(state.messages || []).length) {
    $('messageList').classList.add('empty-state');
    $('messageList').textContent = 'No notes yet.';
  }
  updateFileCount();
});
socket.on('new-file', addFile);
socket.on('new-message', addMessage);
socket.on('message-removed', (id) => {
  const item = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
  if (item) item.remove();
});

$('browseFiles').addEventListener('click', (event) => { event.stopPropagation(); $('fileInput').click(); });
$('dropZone').addEventListener('click', (event) => { if(event.target.id !== 'browseFiles') $('fileInput').click(); });
$('dropZone').addEventListener('keydown', (event) => { if(event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('fileInput').click(); } });
$('fileInput').addEventListener('change', (event) => uploadFiles(event.target.files));
['dragenter','dragover'].forEach(type => $('dropZone').addEventListener(type, event => {event.preventDefault();$('dropZone').classList.add('dragover');}));
['dragleave','drop'].forEach(type => $('dropZone').addEventListener(type, event => {event.preventDefault();$('dropZone').classList.remove('dragover');}));
$('dropZone').addEventListener('drop', event => uploadFiles(event.dataTransfer.files));
$('messageForm').addEventListener('submit', event => {
  event.preventDefault();
  const text = $('messageInput').value.trim();
  if (!text) return;
  socket.emit('send-message', {text}, result => {
    if (!result?.ok) return notify(result?.error || 'Message could not be sent.');
    $('messageInput').value = '';
  });
});
$('clearMessages').addEventListener('click', () => {
  $('messageList').replaceChildren();
  $('messageList').textContent = 'Notes cleared from this screen. Other devices are not affected.';
  $('messageList').classList.add('empty-state');
});
document.querySelectorAll('[data-auth-open]').forEach(button => button.addEventListener('click', () => openAuth(button.dataset.authOpen)));
$('closeAuth').addEventListener('click', closeAuth);
$('authModal').addEventListener('click', event => { if (event.target === $('authModal')) closeAuth(); });
$('loginTab').addEventListener('click', () => setAuthMode('login'));
$('registerTab').addEventListener('click', () => setAuthMode('register'));
$('authForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('authError').textContent = '';
  const username = $('authUsername').value.trim();
  const password = $('authPassword').value;
  const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
  try {
    const response = await fetch(endpoint, {
      method:'POST',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username,password})
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not sign in.');
    updateAuthUI(result.user, true);
    closeAuth();
    notify(authMode === 'register' ? 'Your account has been created.' : 'You are now logged in.');
  } catch (error) {
    $('authError').textContent = error.message;
  }
});
$('logoutButton').addEventListener('click', async () => {
  try {
    await fetch('/api/auth/logout', {method:'POST', credentials:'same-origin'});
    updateAuthUI(null, true);
    notify('You are now sharing as a guest.');
  } catch { notify('Could not log out. Please try again.'); }
});
fetch('/api/auth/me', {credentials:'same-origin'})
  .then(response => response.json())
  .then(data => updateAuthUI(data.user))
  .catch(() => updateAuthUI(null));
