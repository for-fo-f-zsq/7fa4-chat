/**
 * scripts/tools/tools.vite.config.mjs —— 工具包（tools/<id>）独立构建配置。
 *
 * 与主窗口完全解耦：不引入宿主 src/ 或桌面壳相关插件，产物是纯静态页面。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))

const toolId = String(process.env.TOOL_ID || '').trim()
const toolVersion = String(process.env.TOOL_VERSION || '').trim()

if (!/^[a-z0-9][a-z0-9_-]*$/i.test(toolId)) {
  throw new Error(
    `[tools] 缺少或非法的 TOOL_ID：${JSON.stringify(toolId)}。请通过 scripts/tools/build-tools.mjs 构建。`
  )
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(toolVersion)) {
  throw new Error(
    `[tools] 缺少或非法的 TOOL_VERSION：${JSON.stringify(toolVersion)}（期望 x.y.z）。`
  )
}

const outDir = resolve(rootDir, 'dist-tools', toolId, toolVersion)

export default defineConfig({
  root: resolve(rootDir, 'tools', toolId),
  base: './',
  publicDir: false,
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  resolve: {
    alias: {
      '@/ui': resolve(rootDir, 'tools/shared/vendor/ui/index.js'),
      '@shared': resolve(rootDir, 'tools/shared')
    }
  },
  build: {
    outDir,
    emptyOutDir: true,
    assetsInlineLimit: 0,
    minify: 'esbuild',
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]'
      }
    }
  },
  logLevel: 'info',
  clearScreen: false
})
