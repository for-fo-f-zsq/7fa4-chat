// 网页版（方案 A 轻客户端）构建配置。
//
// 与桌面 vite.config.mjs 的差异只有三处，其余前端源码完全共用：
// 1. base 固定为站点上的子路径（site/server.js 把 /7fa4-chat/web/* 映射到 out/web/*，
//    Caddy 的 handle_path 已经剥掉前缀，所以 base 必须写全子路径，否则资源 404）；
// 2. 只打包主窗 index.html，不含 site-notice / tool-window（网页版没有工具窗口）；
// 3. 注入 __7FA4_WEB_BUILD__ = true，src/main.js 据此在 mount 前装载 web-api / web-engine。
//
// target 用 esnext：浏览器版本由用户自控，不需要迁就 WebKitGTK 的 Safari15 约束。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));

export default {
  root: ROOT,
  base: process.env.WEB_BASE || '/7fa4-chat/web/',
  publicDir: resolve(ROOT, 'public'),
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __7FA4_WEB_BUILD__: JSON.stringify(true)
  },
  resolve: {
    alias: {
      '@': resolve(ROOT, 'src')
    }
  },
  build: {
    outDir: resolve(ROOT, 'out/web'),
    emptyOutDir: true,
    target: 'esnext',
    minify: true,
    rollupOptions: {
      // 单入口：网页版没有工具窗口/独立通知窗，少了两个 chunk 也少了对应的 window.api 依赖。
      input: {
        index: resolve(ROOT, 'index.html')
      }
    }
  },
  server: {
    // 与桌面 dev（5173）错开，避免同时开发时抢端口。
    host: '127.0.0.1',
    port: 5174
  }
};
