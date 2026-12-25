/**
 * 网页版构建配置（纯浏览器，不带 Electron 主进程/preload）。
 *
 * 产物目录：out/web/
 * 部署位置：https://jx.7fa4.cn:8888/7fa4-chat/web/
 *   - 站点 node 服务（7fa4-chat-site）把 /web/* 映射到 out/web，
 *     Caddy 的 handle_path /7fa4-chat/* 已经把前缀剥掉，所以这里 base 必须写全
 *     对外路径 /7fa4-chat/web/（生成的资源 URL 才能指对）。
 *   - 换路径/本地预览时用 WEB_BASE 覆盖，例如 WEB_BASE=/ npx vite build --config config/vite.web.config.mjs
 */
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rendererRoot = resolve(rootDir, 'src/renderer')
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))
const webApiProxy = process.env.WEB_API_PROXY ? process.env.WEB_API_PROXY.trim() : ''

const proxyPaths = ['/api', '/logout', '/chat', '/image-proxy', '/user', '/ranklist', '/notices', '/notice']
const devProxy = webApiProxy
  ? Object.fromEntries(
      proxyPaths.map((p) => [
        p,
        {
          target: webApiProxy,
          changeOrigin: true,
          cookieDomainRewrite: '',
        },
      ])
    )
  : undefined

export default defineConfig({
  root: rendererRoot,
  // 子路径部署：所有 JS/CSS/图片/字体 URL 都会带这个前缀（源码里用 assetUrl() 拼静态资源）
  base: process.env.WEB_BASE || '/7fa4-chat/web/',
  publicDir: resolve(rootDir, 'public'),
  plugins: [vue()],
  ...(devProxy ? { server: { proxy: devProxy } } : {}),
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // 网页版构建标记：main.js 靠它在挂载前安装 window.api（web-bootstrap），
    // env.js 也用它判定 isWebBrowser。漏定义会让网页版跳过运行时初始化并报
    // "Cannot read properties of undefined (reading 'loadSetting')"。
    // 桌面/Android 配置（config/electron.vite.config.js）对应注入 false。
    __7FA4_WEB_BUILD__: JSON.stringify(true)
  },
  resolve: {
    alias: { '@': resolve(rendererRoot, 'src') }
  },
  build: {
    outDir: resolve(rootDir, 'out/web'),
    emptyOutDir: true,
    minify: true,
    // main.js 用顶层 await 动态装 platform/web-api.js（桌面端同款写法），需要 es2022+
    target: 'esnext',
    rollupOptions: {
      // 网页版只要主界面；notification.html / （Electron 专属窗口已移除） 是 Electron 专属窗口
      input: { index: resolve(rendererRoot, 'index.html') },
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/')
          if (!normalized.includes('/node_modules/')) return
          if (normalized.includes('/node_modules/katex/')) return 'vendor-katex'
          if (normalized.includes('/node_modules/prismjs/')) return 'vendor-prism'
          if (
            normalized.includes('/node_modules/vue/') ||
            normalized.includes('/node_modules/@vue/')
          ) {
            return 'vendor-vue'
          }
        }
      }
    }
  }
})
