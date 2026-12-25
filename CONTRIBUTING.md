# Contributing

Thank you for contributing to `7fa4-chat-server`!

## Principles

- **Zero runtime dependencies**: rely exclusively on built-in Node.js modules (`node:sqlite`, `node:http`, `node:crypto`, `node:fs`, `node:zlib`, etc.) targeting Node `>=22.5.0`.
- **Self-hosted & neutral defaults**: never commit personal domains, production credentials, user databases, or brand-specific external URLs.
- **Security by default**: enforce strict path containment, bounded rate limits, safe MIME handling, and audit logging on privileged actions.

## Development Setup

```bash
git clone <your-fork-url>
cd 7fa4-chat-server

# Optional: inspect available environment knobs
cp .env.example .env

# Run the test suite
npm test

# Start the server locally
npm start
```

## Checks Before Opening a Pull Request

1. Syntax check all JavaScript files:
   ```bash
   find src scripts test -type f \( -name '*.js' -o -name '*.mjs' \) -exec node --check {} +
   ```
2. Run the test suite:
   ```bash
   npm test
   ```
3. Verify Docker builds cleanly if you changed packaging or runtime files:
   ```bash
   docker build -t 7fa4-chat-server:dev .
   ```
4. Ensure no secrets, `data/`, `.env`, `config.json`, or `*.db` files are staged.
5. Update `README.md`, `.env.example`, or `config.example.json` if you add or modify configuration options.

## Pull Request Guidelines

- Keep PRs focused and small.
- Describe the motivation, behavior change, and how you tested it.
- Include tests in `test/` for new behavior or bug fixes.
