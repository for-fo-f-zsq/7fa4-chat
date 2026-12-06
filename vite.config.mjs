/**
 * 前端（Vue 3 SPA）构建配置 —— 桌面（Tauri 1.8）/ Android / 浏览器共用同一份产物。
 *
 * 目录约定（标准 Tauri 布局）：
 *   - 入口 HTML 在仓库根：index.html / site-notice.html / tool-window.html
 *   - 前端源码在 `src/`，静态资源在 `public/`
 *   - 产物目录 `dist/`（src-tauri/tauri.conf.json 的 build.distDir 指向 `../dist`；
 *     Rust 侧 `tauri-dist/` 资源由打包器从 dist 拷贝，本地 HTTP 服务按 dist 根托管）
 *   - 别名：`@` → src
 *
 * 关于 build.target：必须显式指定，不能沿用 Vite 默认的 'modules'。
 *   1) 默认 target（chrome87/safari14/...）不支持顶层 await，而 src/main.js 用
 *      `await import('./platform/web-api.js')` 动态装 Web/Android 适配层 —— esbuild 会直接报
 *      “Top-level await is not available in the configured target environment” 构建失败。
 *   2) 目标机 NOILinux = Ubuntu 20.04 + WebKitGTK 2.38.6（≈ Safari 16.0），必须低于 Safari 16.4
 *      （RegExp lookbehind / UnicodeSets 等语法从 16.4 才支持，见
 *      scripts/tauri-shim/check-webkit-compat.mjs 的检测项）。
 *   综合取 `['safari15']`：支持顶层 await，输出语法在 WebKitGTK 2.38.6 上可解析；
 *   Windows WebView2 / macOS WKWebView 的引擎都更新，同一份产物同样兼容。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';

const ROOT = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));

export default {
  root: ROOT,
  publicDir: resolve(ROOT, 'public'),
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // 桌面构建显式声明 false：src/main.js 里 `if (__7FA4_WEB_BUILD__)` 才能被静态折叠掉，
    // 网页版运行时（web-api / web-engine）不会进桌面 bundle。
    __7FA4_WEB_BUILD__: JSON.stringify(false)
  },
  resolve: {
    alias: {
      '@': resolve(ROOT, 'src')
    }
  },
  build: {
    outDir: resolve(ROOT, 'dist'),
    emptyOutDir: true,
    target: ['safari15'],
    minify: true,
    rollupOptions: {
      input: {
        index: resolve(ROOT, 'index.html'),
              'site-notice': resolve(ROOT, 'site-notice.html'),
        'tool-window': resolve(ROOT, 'tool-window.html')
      }
    }
  },
  server: {
    // 安卓 Gradle 工程、Rust target 与构建产物不参与前端 HMR，避免构建时整页 reload 抖动
    watch: { ignored: ['**/android/**', '**/crates/**', '**/src-tauri/**', '**/out/web/**', '**/dist-tools/**', '**/site/data/**', '**/tmp/**'] },

    // host 默认 'localhost' 时 Vite 只绑一个地址族（本机为 ::1），壳/浏览器解析到 127.0.0.1 会连不上；固定 IPv4 回环
    host: '127.0.0.1',
    port: 5173
  }
};
