# Security Policy

## Supported Versions

Only the latest release on the default branch receives security fixes.

| Version | Supported |
| --- | --- |
| 1.x | Yes |
| < 1.0 | No |

## Reporting a Vulnerability

Please do **not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately through one of the following channels:
- **GitHub Private Vulnerability Reporting** (Security tab → "Report a vulnerability"), if enabled on the repository fork/host.
- Or contact the repository maintainers directly via email/private channel listed on the repository page.

When reporting, please include:
1. Affected version / commit hash.
2. Reproduction steps or a minimal proof of concept.
3. Relevant configuration (redacted — never send passwords, cookies, tokens, or private keys).
4. Impact assessment if known.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Hardening Checklist for Operators

- Run behind a TLS-terminating reverse proxy (Caddy or Nginx) with `TRUST_PROXY=true` and `COOKIE_SECURE=auto` (or `true`).
- Keep `HOST=127.0.0.1` when using a local reverse proxy.
- Use `REGISTRATION_MODE=closed` or `REGISTRATION_MODE=invite` for private communities.
- Store secrets (`.env`, `config.json`) with restrictive permissions (`chmod 600`) and never commit them.
- Avoid passing passwords via `--password` on shared machines (prefer interactive prompt, `--password-stdin`, or `USER_PASS`).
- Keep `DATA_DIR` backed up regularly using `node scripts/backup.mjs backup`.
- Review `CORS_ALLOWED_ORIGINS` and keep it empty unless cross-origin browser clients are explicitly required.
- Consider setting `ANON_TOOL_CATALOG=false` if tool packages should only be listed for authenticated users.
