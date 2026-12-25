/**
 * Android (Capacitor) 专用单入口构建配置。
 *
 * 产物目录：out/android/
 * 仅保留 index.html（剔除 Electron 专用的 site-notice.html / tool-window.html），
 * 目标降到 es2020 以兼容更老的 Android WebView。
 */
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rendererRoot = resolve(rootDir, 'src/renderer')
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))

export default defineConfig({
  root: rendererRoot,
  base: './',
  publicDir: resolve(rootDir, 'public'),
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __7FA4_PLATFORM__: JSON.stringify('android'),
    __7FA4_WEB_BUILD__: JSON.stringify(false),
  },
  resolve: {
    alias: { '@': resolve(rendererRoot, 'src') },
  },
  build: {
    outDir: resolve(rootDir, 'out/android'),
    emptyOutDir: true,
    minify: true,
    target: 'es2020',
    rollupOptions: {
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
    },
  },
})
