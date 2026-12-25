<p align="center"><img src="site/public/assets/icon.png" width="96" alt="7FA4 Chat"></p>

<h1 align="center">7FA4 Chat</h1>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  Cross-platform chat client for the 7FA4 OJ community and self-hosted backends (Electron Desktop · Web PWA · Android Capacitor · Self-Hosted Server)
</p>

<p align="center">
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat/releases">Releases</a> ·
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat">GitHub</a> ·
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat/tree/server">Self-Hosted Backend (server branch)</a> ·
  <a href="CHANGELOG">CHANGELOG</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://jx.7fa4.cn:8888/article/134">API Docs</a>
</p>

---

## Overview

7FA4 Chat (current mainline **5.1.0** on `main`) shares one Vue 3 frontend and message-engine contract across multiple platforms:

- **Desktop (Windows / Linux / macOS)**: Electron 41 shell with system tray, native notifications, encrypted SQLite storage (`node:sqlite` + AES-256-GCM), V8 bytecode packaging (`bytenode`), and in-app auto-updates (`electron-updater`).
- **Web PWA**: Lightweight standalone browser SPA installable as a PWA, supporting both official OJ cookies and in-app login against self-hosted instances.
- **Android**: Capacitor 7 native shell with a dedicated single-entry build (`out/android`), wired up to native storage (IndexedDB), notifications, browser, filesystem, and sharing plugins.
- **Self-Hosted Backend**: Zero-dependency Node.js 22+ + SQLite server on the [`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) branch. The same client binary can switch between official mirrors and self-hosted servers at runtime.

## Highlights

- **Unified capability registry & modular engines**: `src/renderer/src/platform/capabilities.js` serves as the single source of truth combining host capabilities with server-negotiated `caps`. The browser/mobile engine is split into `engine/core` and `engine/web` with dual sync strategies (`web-lite` for lightweight baseline sync, `android-full` for full initial crawl with persistent baselines). Android uses native Capacitor plugins and a dedicated single-entry Vite config (`config/vite.android.config.mjs` → `out/android`).
- **Upgraded cross-platform voice**: Finite-state recorder (`useVoiceRecorder.js`) with live Web Audio waveform sampling, dual upload/inline transport (`files` / `inline`) with dynamic duration budgeting from `limit.length_limit`, `pointerId`-tracked slide-up-to-cancel gesture (`useVoiceGesture.js`), and a singleton player (`useVoicePlayer.js`) featuring seek, playback rate, auto-next for unheard clips, and an LRU Blob cache.
- **Tool Protocol v2**: Single `manifest.json` v2 per tool, minimal isolated preload (`src/preload/tool-host.js`) stripping main-window IPC, RPC v2 with structured errors / `AbortSignal` cancellation / `Transferable` zero-copy `ArrayBuffer` fast path, and the unified `window.tool7fa4` SDK (`tools/shared/sdk.js`).
- **Self-hosted open-source backend ([`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) branch)**: Zero runtime dependencies (Node.js `>=22.5.0` + `node:sqlite`), ready for Docker Compose / systemd / Caddy / Nginx, featuring HTTP `Range`/`206` streaming downloads, a Tool Protocol v2 ZIP-validated store, built-in admin console (`/admin`), health checks, and MIT licensing.
- **Native app-feel polish**: Chrome-level `user-select: none` with an allowlist for inputs, editable regions, and code blocks; default arrow cursor, refined `hover` / `active` / `focus-visible` states, global `overscroll-behavior: none`, and a global `contextmenu` guard allowing native menus only on editable controls, links, explicit opt-ins, or active text selections (`src/renderer/src/main.js`).
- **Multi-backend isolation**: Switch `API URL` from the login screen or settings; local SQLite databases, attachment caches, tool data, and encrypted credentials are strictly partitioned by `serverId`. Also includes in-app profile editing, 12 class-mode DND schedules, 6 themes, KaTeX math, and Prism code highlighting.

### Built-in Tools

| Tool | Description |
| --- | --- |
| Calculator | Scientific calculator: expressions, factorials, fast power, logs, combinatorics, gcd/lcm, factorization, modular inverse |
| Graph Editor | Interactive graph editor: click-to-add nodes, drag edges, force layout, connected components / bridges / MST / bipartite highlighting |
| Image Editor | Brush / eraser / line / arrow / rect / ellipse / mosaic / text, resize, rotate/flip, undo/redo, export |
| Markdown | Markdown editor & preview: open/create/save files and export as PNG |
| Math | Offline GeoGebra graphing calculator for functions and interactive geometry |

Tools contain no Node.js or native code and run in isolated sandboxed windows (`tool://<id>/…`). See [Tool Protocol v2](docs/tools/工具开发协议.md) (Chinese spec).

## Branches

| Branch | Purpose |
| --- | --- |
| `main` | Active mainline (5.1.0): Electron desktop, Web PWA, Android Capacitor, tool platform, and website |
| [`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) | Self-hosted open-source backend: zero-dep Node.js 22+ + SQLite, admin console, Tool v2 store (MIT) |
| `tauri` | Archived Tauri + Rust generation (5.0.0) for historical reference |

## Repository Layout

```text
7fa4-chat/
├─ src/
│  ├─ main/                     # Electron main process
│  │  ├─ app/                   # App modules (proxy server, security, settings, updater, file drag, engine bridge, notice window)
│  │  ├─ engine/                # Main-process JS message engine (14 CommonJS modules)
│  │  ├─ lib/                   # Shared helpers (atomic fs, MIME, network guard, ZIP)
│  │  ├─ tools/                 # Tool platform services (CSP, KV store, store catalog, submissions, system caps)
│  │  ├─ storage.js             # SQLite (WAL) + AES-256-GCM storage
│  │  ├─ tool-platform.js       # Tool Platform v2 dispatcher
│  │  ├─ tool-windows.js        # Standalone tool window manager
│  │  ├─ server-profile.js      # Multi-backend serverId partitioning
│  │  ├─ index.js               # Main entry
│  │  └─ loader.js              # Packaged entry (loads index.jsc via bytenode)
│  ├─ preload/                  # index.js / site-notice.js / tool-host.js (minimal isolated tool preload)
│  ├─ shared/                   # Shared protocol constants (tool-protocol.js)
│  └─ renderer/src/             # Vue 3 frontend
│     ├─ platform/              # Runtime profile & unified capability registry (electron / web / android)
│     ├─ engine/                # Engine bridge & core (bridge/apply/web-engine, core/, web/)
│     ├─ tools/                 # Renderer-side tool bridge host (protocol, permissions, theme, handlers)
│     ├─ composables/           # Composables (voice recorder/gesture/player FSM, polling, settings, tools)
│     ├─ components/            # UI components (chat, modals, panels, settings submodules, tool host)
│     └─ css/                   # Tokens, themes, base reset, and component styles
├─ tools/                       # 5 standalone tool packages (single manifest.json v2)
│  └─ shared/bridge/            # RPC v2 client, error model, and unified SDK (sdk.js)
├─ site/                        # Official site, tool store, feedback, and Web PWA hosting
│  ├─ lib/                      # Site helpers (fs store, HTTP, path guard, SemVer, ZIP)
│  ├─ tools/                    # Public & admin tool store handlers
│  └─ web-src/                  # Site frontend sources
├─ android/                     # Capacitor 7 Android native project
├─ config/                      # Vite configs for electron, tools, web, android, and site
├─ scripts/                     # Build, release, tool, data, and platform scripts
├─ tests/                       # engine / unit / web / site suites + run-all.mjs runner
├─ deploy/                      # Server auto-deployment templates
└─ docs/                        # Architecture, contributor guide, and Tool Protocol v2 docs
```

## Quick Start

### Prerequisites

- **Node.js 22+** (required for `node:sqlite` in both the desktop main process and self-hosted backend)
- Use `npm ci` to install all dependencies (`devDependencies` hold frontend, Vite, and Capacitor packages; `electron-builder` bundles only runtime `dependencies`)
- Android builds require Android SDK, Gradle, and JDK

### Develop

```bash
npm ci

npm run dev            # Electron desktop app (local express + Vite at 127.0.0.1:5173)
npm run dev:web        # Web PWA dev server
npm run site:dev       # Official site / tool store server
```

### Build

```bash
npm run build                  # Desktop build (KaTeX sync, font pruning, V8 bytecode)
npm run pack                   # Unpacked directory (electron-builder --dir)
npm run dist                   # Installers (Win NSIS/zip · Linux AppImage/deb · macOS dmg/zip)
npm run build:web              # Build Web PWA to out/web/
npm run build:web:site         # Build Web PWA and sync into site/public/web/
npm run build:android:assets   # Dedicated single-entry Android build to out/android/
npm run sync:android           # Build assets and run npx cap sync android
npm run build:android          # Build Android APK
npm run build:tools            # Build all tools & store zips (dist-tools/packages/)
npm run tools:local            # Build tools and install into local userData
npm run site:build             # Build static website
```

### Test

```bash
node tests/run-all.mjs         # Full suite (alias: npm test — engine / unit / tools / web)
node tests/run-all.mjs --list  # List scheduled test files
npm run site:test              # Local integration check for site & tool store
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): Process model, modular main process & engine, capability registry, security model, Tool Platform v2, storage, and multi-platform builds (Chinese)
- [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md): Environment setup, directory conventions, commands, debugging, tool development, and release workflow (Chinese)
- [docs/tools/工具开发协议.md](docs/tools/工具开发协议.md): Tool Protocol v2 specification (`manifest.json`, permissions, RPC v2, `window.tool7fa4` SDK) (Chinese)
- [CHANGELOG](CHANGELOG): Release notes

## Feedback & License

- Bug reports & feature requests: in-app feedback or [GitHub Issues](https://github.com/for-fo-f-zsq/7fa4-chat/issues)
- License: [MIT](LICENSE)
