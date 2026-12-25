# 7fa4-chat-server

[简体中文](./README.md)

A self-hosted, **zero-dependency** Node.js (`>=22.5.0`) + built-in `node:sqlite` backend for **7FA4 Chat**.

## Highlights

- **Zero external runtime dependencies**: built solely on Node.js standard library modules (`node:http`, `node:sqlite`, `node:crypto`, `node:zlib`, etc.).
- **Built-in Web Client Hosting (`/web/`)**: serves static PWA builds from `WEB_DIR` with SPA fallback routing and immutable asset caching.
- **Built-in Admin Console (`/admin`)**: manage users, invites, groups, watches, messages, files, notices, tool packages, and audit logs. Server branding loads dynamically from `GET /api/public/info`.
- **Rich Media & Range Streaming**: streaming uploads with MIME allowlisting and full HTTP `Range` / `206 Partial Content` / `416` downloads for audio/video seeking.
- **Tool Protocol v2 Store**: pure-Node ZIP validation (CRC32, ZIP-slip, symlink & zip-bomb protection), SemVer 2.0.0 checks, optional SHA-256 verification, and atomic catalog updates.
- **Hardened Defaults**: non-blocking `scrypt` password hashing, bounded login rate limiting, CSRF `Origin`/`Referer` checks, strict CORS allowlisting, security headers, WAL-mode SQLite migrations, and graceful shutdown.

---

## Quickstart

### Option 1: Docker Compose (recommended)

```bash
cp .env.example .env
# Optional: edit .env (e.g. SERVER_NAME, REGISTRATION_MODE, ADMIN_BOOTSTRAP_USER/PASS)

# Prepare host data directory matching container's non-root node user (UID/GID 1000)
mkdir -p data/uploads data/packages
chown -R 1000:1000 data

docker compose up -d
curl -fsS http://127.0.0.1:8090/healthz
```

To also serve the web client (PWA), place its built files in `./web/` and uncomment the `./web:/app/web:ro` volume in [docker-compose.yml](docker-compose.yml).

### Option 2: Direct Node.js (`>=22.5.0`)

```bash
cp .env.example .env
# Export env vars or use config.json:
cp config.example.json config.json

npm start
```

Verify the server is healthy:

```bash
curl -fsS http://127.0.0.1:8090/healthz
curl -fsS http://127.0.0.1:8090/readyz
```

### Option 3: systemd (Linux)

```bash
sudo useradd --system --home /opt/7fa4-chat-server --shell /usr/sbin/nologin chatuser
sudo mkdir -p /opt/7fa4-chat-server/data /opt/7fa4-chat-server/web
sudo cp -r . /opt/7fa4-chat-server/
sudo cp /opt/7fa4-chat-server/.env.example /opt/7fa4-chat-server/.env
sudo chown -R chatuser:chatuser /opt/7fa4-chat-server
sudo chmod 600 /opt/7fa4-chat-server/.env

sudo cp deploy/7fa4-chat-server.service /etc/systemd/system/7fa4-chat-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now 7fa4-chat-server
sudo systemctl status 7fa4-chat-server
```

---

## Reverse Proxy Setup

Always terminate TLS at a reverse proxy and keep `HOST=127.0.0.1` on the Node server. Set:

```env
TRUST_PROXY=true
COOKIE_SECURE=auto
```

### Caddy (automatic HTTPS)

Copy [deploy/Caddyfile.example](deploy/Caddyfile.example) to `/etc/caddy/Caddyfile`, replace `chat.example.com` with your domain, and reload Caddy:

```bash
sudo systemctl reload caddy
```

### Nginx

Copy [deploy/nginx.conf.example](deploy/nginx.conf.example) to `/etc/nginx/sites-available/7fa4-chat-server`, replace `chat.example.com` and TLS certificate paths, enable the site, and reload Nginx:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Both templates configure:
- `64MB` request body limit (matching default `TOOL_MAX_ZIP_BYTES`).
- Unbuffered streaming & `Range` / `206 Partial Content` passthrough for mobile/Safari voice and video playback.
- Proper `X-Forwarded-For` and `X-Forwarded-Proto` forwarding.

---

## Configuration

Configuration is resolved with precedence:

`built-in defaults` < `config.json` (or `CONFIG_PATH`) < `environment variables`

Templates are provided in [.env.example](.env.example) and [config.example.json](config.example.json).

| Env Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker). |
| `PORT` | `8090` | Listen port. |
| `SERVER_ID` | `self-hosted` | Server identifier exposed by `/api/public/info` & `/chat/info`. |
| `SERVER_NAME` | `7FA4 Chat Server` | Display name shown in clients & admin console. |
| `SERVER_DESCRIPTION` | `""` | Optional server description. |
| `DATA_DIR` | `./data` | Root directory for SQLite DB, uploads, and tool packages. |
| `WEB_DIR` | `./web` | Directory holding static web client (PWA) build files. |
| `ROOT_REDIRECT` | `/web/` | Redirect target for `GET /` (empty string disables redirect). |
| `REGISTRATION_MODE` | `closed` | User signup policy: `closed`, `invite`, or `open`. |
| `DEFAULT_GROUP_TITLE` | `General` | Title of the auto-created default group. |
| `ADMIN_BOOTSTRAP_USER` | `""` | Optional bootstrap admin username created idempotently on startup. |
| `ADMIN_BOOTSTRAP_PASS` | `""` | Password for bootstrap admin (never logged). |
| `SESSION_TTL_DAYS` | `30` | Session lifetime in days. |
| `COOKIE_SECURE` | `auto` | `auto` (HTTPS-aware), `true`, or `false`. |
| `LENGTH_LIMIT` | `102400` | Max message body size in bytes. |
| `FILE_LIMIT` | `10485760` | Max file upload size in bytes (10 MiB). |
| `TOOL_MAX_ZIP_BYTES` | `67108864` | Max tool package ZIP size in bytes (64 MiB). |
| `TOKEN_MAX` | `100` | Max chat tokens allowed per sliding window. |
| `TOKEN_WINDOW_SEC` | `60` | Sliding window duration in seconds for chat rate limiting. |
| `TIME_LIMIT` | `2400` | Message edit/recall time window in seconds. |
| `ENFORCE_DM_WATCHES` | `false` | Require recipient to watch sender before permitting DMs. |
| `ANON_TOOL_CATALOG` | `true` | Allow anonymous reads of `GET /api/tools/catalog`. |
| `LEGACY_MD5_COMPAT` | `true` | Accept legacy clients submitting `md5(password + 'syzoj2_xxx')`. |
| `CORS_ALLOWED_ORIGINS` | `""` | Comma-separated cross-origin allowlist (empty = same-origin only). |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` headers from proxy. |
| `ENABLE_TOOLS` | `true` | Enable Tool Protocol v2 catalog and downloads. |
| `ENABLE_ADMIN` | `true` | Enable `/admin` console and `/api/admin/*` routes. |
| `ENABLE_WEB` | `true` | Enable static hosting of `WEB_DIR` at `/web/`. |
| `LOGIN_RATE_MAX` | `10` | Max login attempts per window per IP/username. |
| `LOGIN_RATE_WINDOW_SEC` | `600` | Login rate-limit window in seconds. |

---

## User & Invite Management CLI

Manage users and invite codes directly against the SQLite database:

```bash
# Create user (prompts for password without echo)
npm run users -- create alice --nickname "Alice"
npm run users -- create admin --admin --nickname "Admin"

# Pass password non-interactively via stdin or env var
printf '%s\n' "$SECRET" | node scripts/manage-users.mjs create bob --password-stdin
USER_PASS="$SECRET" node scripts/manage-users.mjs passwd bob

# Role & moderation commands
node scripts/manage-users.mjs promote alice
node scripts/manage-users.mjs demote alice
node scripts/manage-users.mjs ban bob --days 7
node scripts/manage-users.mjs unban bob
node scripts/manage-users.mjs delete bob
node scripts/manage-users.mjs list

# Invite codes (for REGISTRATION_MODE=invite)
node scripts/manage-users.mjs invite-create --max-uses 5 --days 30 --note "Batch A"
node scripts/manage-users.mjs invite-list
node scripts/manage-users.mjs invite-delete <CODE>
```

---

## Connecting Clients

- **Web client (PWA)**: open `https://<your-domain>/web/` (same-origin requests to `/api/*` and `/chat/*`).
- **Desktop / Mobile clients**: add server URL `https://<your-domain>` in server settings. Clients discover capabilities and limits via `GET /api/public/info` and `GET /chat/info`.
- **Admin console**: open `https://<your-domain>/admin` and sign in with an admin account (`is_admin=1`).

---

## API & Tool Protocol v2 Overview

| Area | Endpoints |
| --- | --- |
| Health | `GET /healthz` (DB liveness), `GET /readyz` (DB + writable data dirs) |
| Discovery | `GET /api/public/info`, `GET /chat/info` |
| Auth | `POST /api/login`, `POST /api/register`, `POST /logout` (also accepts `GET /logout`) |
| Messaging | `GET /chat/users`, `GET /chat/chat`, `POST /chat/chat`, `GET /chat/target-times`, `POST /chat/group`, `POST /user/:id/friend/json`, `POST /user/:id/edit`, `GET /notices`, `POST /notice/:id/:field/:val` (`checked\|noticed\|confirm\|read`, `1\|0`; legacy `GET` compat) |
| Files | `POST /api/files` (streaming upload), `GET/HEAD /api/files/:id` (32-char lowercase hex ID, `Range` / `206` / `416` support) |
| Tool Store v2 | `GET /api/tools/catalog`, `GET /api/tools/:id`, `GET/HEAD /api/tools/:id/download` |
| Admin | `/admin`, `/api/admin/*` (including `POST /api/admin/logout`, users, invites, watches, groups, messages, files, notices, tools, audit logs, config summary) |

### Tool Protocol v2 Packages

Admin users upload `.zip` packages containing a `manifest.json` (`manifestVersion: 2`, with v1 compatibility). On upload, the server validates:
- ZIP central-directory integrity & CRC32 checksums
- Protection against ZIP-slip path traversal, symlinks, and zip bombs (per-entry, total size, and compression ratio)
- SemVer 2.0.0 versioning and canonical granular permissions (with monotonic version check; admins can override via `force`)
- Optional per-file SHA-256 checksums (and byte sizes) when declared in `manifest.files`

---

## Backup & Restore

### Online Backup (safe while running)

Uses SQLite `VACUUM INTO` and copies `uploads/` and `packages/` into a timestamped folder (or custom `destDir`):

```bash
npm run backup -- backup
# or specify a target directory:
node scripts/backup.mjs backup ./backups/2026-12-25
```

### Restore

Stop the server first, verify and restore from a backup directory with `--force`, then restart:

```bash
# systemd
sudo systemctl stop 7fa4-chat-server
node scripts/backup.mjs restore ./backups/2026-12-25 --force
sudo systemctl start 7fa4-chat-server
```

---

## Security Notes

- Always run behind HTTPS in production with `TRUST_PROXY=true` and `COOKIE_SECURE=auto`.
- Keep `HOST=127.0.0.1` when behind a local reverse proxy.
- Do not commit `.env`, `config.json`, `data/`, `backups/`, or TLS keys.
- Use `REGISTRATION_MODE=closed` or `invite` for private deployments.
- See [SECURITY.md](SECURITY.md) for vulnerability reporting and operator hardening guidance.

## License

[MIT](LICENSE)
