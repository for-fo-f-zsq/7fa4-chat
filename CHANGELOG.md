# Changelog

All notable changes to `7fa4-chat-server` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-25

### Added
- Neutral, open-source self-hosted configuration via `config.json` / `CONFIG_PATH` and comprehensive environment variables (`.env.example`, `config.example.json`).
- Health and readiness probes (`GET /healthz`, `GET /readyz`) and public server info endpoint (`GET /api/public/info`).
- Configurable registration modes (`closed`, `invite`, `open`) with `POST /api/register` and `invite_codes` database table + admin/CLI CRUD.
- Optional idempotent bootstrap admin creation (`ADMIN_BOOTSTRAP_USER` / `ADMIN_BOOTSTRAP_PASS`).
- Online streaming file uploads and full HTTP `Range` / `206 Partial Content` / `416` media downloads with safe MIME allowlisting and `nosniff`.
- Tool Protocol v2 store (`src/tools.js`) with pure-Node ZIP central-directory parsing, ZIP-slip/symlink/zip-bomb protection, SemVer checks, optional SHA-256 verification, and atomic catalog updates.
- Bounded rate limiting middleware for login endpoints, CORS allowlisting, Origin/Referer CSRF verification, and security headers.
- Database schema migrations via `PRAGMA user_version`, missing performance indexes, and periodic expired-session garbage collection.
- Hardened deployment assets: `Dockerfile` (non-root `node` user, healthcheck), `docker-compose.yml`, generic `deploy/nginx.conf.example`, `deploy/Caddyfile.example`, and hardened `deploy/7fa4-chat-server.service`.
- Expanded `scripts/manage-users.mjs` CLI (`create`, `passwd`, `promote`, `demote`, `ban`, `unban`, `delete`, `list`, `invite-create`, `invite-list`, `invite-delete`) with hidden password prompt, `--password-stdin`, and `USER_PASS`.
- Online backup and restore CLI (`scripts/backup.mjs`) using SQLite `VACUUM INTO`.
- GitHub Actions CI workflow (`.github/workflows/ci.yml`), `LICENSE` (MIT), `SECURITY.md`, `CONTRIBUTING.md`, and rewritten open-source `README.md`.

### Changed
- Removed personal domain/brand defaults from code, docs, and deploy templates.
- Admin panel (`src/admin.html`) dynamically hydrates server branding from `GET /api/public/info`.
- Renamed rate-limit configuration to `TOKEN_MAX` / `TOKEN_WINDOW_SEC` and cookie security to `COOKIE_SECURE` (`auto`|`true`|`false`).
- Graceful `SIGTERM`/`SIGINT` shutdown with SQLite WAL checkpoint and clean close.

### Security
- Revoke admin session tokens server-side on `POST /api/admin/logout`.
- Strict `type` validation on `POST /api/admin/messages/purge` (rejects ambiguous `'All'` combined with `target`).
- Unlink physical files after DB commit on user deletion and enforce `realpathSync` symlink containment via `safeJoin`.
- Non-blocking `crypto.scrypt` password hashing and validation via `validateNewPassword`.
- Safe URL parsing (`safeParseUrl`) to avoid throwing on malformed `Host` headers.
