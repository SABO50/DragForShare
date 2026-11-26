# DragForShare 1.2.0

DragForShare provides room-code-free file and text sharing. Visitors can share as guests without registering, or optionally create an account and log in. The private owner dashboard remains separate at `/admin.html`.

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Optional visitor accounts

- Visitors can upload files and send notes as guests without an account.
- Visitors may select **Create account** or **Log in** in the top navigation.
- Usernames are 3–20 letters, numbers or underscores.
- Passwords must be 10–128 characters. Passwords are stored as salted scrypt hashes, not plaintext.
- Account data is stored in `DATA_DIR/users.json`.
- The account session is held in a signed, HTTP-only cookie and requires `SESSION_SECRET`.
- There is no email verification or password-recovery flow in this version. Do not use a password that you use on another service.

**Important account limitation:** Signing in identifies a visitor; it does not create a private file vault or private sharing room. Shared files and notes still appear to devices grouped into the same detected network, whether those visitors are signed in or guests. Do not upload confidential files.

## Owner dashboard

Open `/admin.html`. Configure these environment variables before starting the server:

- `ADMIN_PASSWORD`: a long, unique owner password.
- `SESSION_SECRET`: a cryptographically random secret of at least 32 characters.

Example on Windows CMD (for this terminal session only):

```cmd
set "ADMIN_PASSWORD=use-a-long-unique-password-here"
set "SESSION_SECRET=replace-with-a-long-random-secret-of-at-least-32-characters"
npm start
```

Keep these secrets private. If you have already shared a real password or session secret in a chat or screenshot, replace both with new private values. Do not commit secrets to GitHub. Set them in the hosting provider's environment-variable settings.

## Render deployment

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Add `ADMIN_PASSWORD` and `SESSION_SECRET` in Render's environment settings.
- Set `NODE_ENV=production`.
- Set `DATA_DIR` and `UPLOAD_DIR` to paths on persistent storage if the host supports it.

**Storage warning:** A typical free cloud service filesystem is ephemeral, so uploaded files, metadata and user accounts may be lost after redeploy/restart. Configure persistent storage or external database/object storage before a real public launch.

## Network behavior — important limitation

This is not true Wi-Fi discovery. The server groups devices by the IP address it observes. On a typical home Wi-Fi network, devices often share one public IP, so they will usually see the same content. Mobile carrier NAT, VPNs, guest Wi-Fi, proxies and shared public networks can cause unrelated people to be grouped together or devices to be separated. This can expose shared content to other people on a shared public network.

The service does not provide end-to-end encryption. The owner dashboard can view shared message text and file metadata for moderation. Make this clear in your privacy notice. Add stronger abuse prevention, malware scanning, durable storage, monitoring and a privacy/legal review before public launch.

## Limits

- Maximum file size: 100 MB (hosting providers may impose lower limits).
- Automatic expiration: 30 minutes.
- Messages: maximum 2,000 characters.
