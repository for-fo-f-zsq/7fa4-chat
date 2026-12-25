import { defineConfig } from 'electron-vite';
import { resolve, join } from 'path';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { createProxyMiddleware } from 'http-proxy-middleware';
import vue from '@vitejs/plugin-vue';

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

const DEV_PORT_FILE = resolve(tmpdir(), '7fa4-chat-dev-port');
const API_PREFIXES = ['/api', '/logout', '/chat', '/image-proxy', '/user', '/ranklist', '/notices', '/notice'];
// 主进程端口不固定（1145 可能被别人的进程长期占用），只能每次请求读它写的握手文件
function readDevPort() {
  try {
    const port = Number(readFileSync(DEV_PORT_FILE, 'utf8').trim());
    if (Number.isInteger(port) && port > 0) return port;
  } catch { /* 主进程还没写入（启动竞态） */ }
  return 0;
}

// dev 下渲染层 API 都是相对路径，要转给主进程 express；目标端口运行时才定，故不能用静态 server.proxy
const devApiProxyPlugin = () => ({
  name: 'dev-api-proxy',
  apply: 'serve',
  configureServer(server) {
    let proxy = null;
    let proxyPort = 0;
    server.middlewares.use((req, res, next) => {
      const url = req.url || '';
      if (!API_PREFIXES.some((p) => url.startsWith(p))) return next();
      const port = readDevPort();
      if (!port) {
        res.statusCode = 503;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        return res.end('本地服务尚未就绪（主进程还没写入端口），请稍后重试');
      }
      if (port !== proxyPort) {
        proxy = createProxyMiddleware({ target: `http://127.0.0.1:${port}`, changeOrigin: true });
        proxyPort = port;
      }
      return proxy(req, res, next);
    });
  }
});

// 主进程使用 CJS require('./storage') / require('./tool-windows')，vite 不会打包相对 CJS 依赖，
// 该插件在构建产物中原样输出这些文件，保证运行时 require 可解析（新增主进程 CJS 模块要加到这里）。
const MAIN_CJS_MODULES = ['storage.js', 'tool-windows.js', 'tool-platform.js', 'server-profile.js'];
const MAIN_CJS_DIRS = ['engine', 'lib', 'app', 'tools'];
const copyStoragePlugin = () => ({
  name: 'copy-storage-file',
  generateBundle() {
    for (const file of MAIN_CJS_MODULES) {
      this.emitFile({ type: 'asset', fileName: file, source: readFileSync(resolve('src/main', file), 'utf8') });
    }
    this.emitFile({ type: 'asset', fileName: 'shared/tool-protocol.js', source: readFileSync(resolve('src/shared/tool-protocol.js'), 'utf8') });
    // 主进程多文件 CommonJS 目录：按存在性递归原样拷到 out/main/<dir>（运行时 require 可解析）。
    const walk = (dir, base, targetPrefix) => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        const rel = base ? `${base}/${name}` : name;
        if (statSync(abs).isDirectory()) walk(abs, rel, targetPrefix);
        else if (name.endsWith('.js')) this.emitFile({ type: 'asset', fileName: `${targetPrefix}/${rel}`, source: readFileSync(abs, 'utf8') });
      }
    };
    for (const sub of MAIN_CJS_DIRS) {
      const absDir = resolve('src/main', sub);
      if (existsSync(absDir)) walk(absDir, '', sub);
    }
  }
});

export default defineConfig({
  main: {
    plugins: [copyStoragePlugin()],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        input: {
          index: resolve('src/main/index.js')
        },
        output: {
          entryFileNames: 'index.js' // build-jsc.mjs 依赖 out/main/index.js
        }
      }
    }
  },
  preload: {
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.js'),
          'site-notice': resolve('src/preload/site-notice.js'),
          'tool-host': resolve('src/preload/tool-host.js')
        }
      }
    }
  },
  renderer: {
    // 5.0.0 前端布局（Electron 标准结构）：入口 HTML 与源码都在 src/renderer/，
    // 源码根 src/renderer/src/（5.0.0 app/ 迁入），静态资源仍放仓库根 public/
    root: resolve('src/renderer'),
    publicDir: resolve('public'),
    plugins: [vue(), devApiProxyPlugin()],
    // 5.0.0 前端用 define 常量区分构建目标：Electron 版为“原生壳”，不是网页版
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __7FA4_WEB_BUILD__: JSON.stringify(false)
    },
    build: {
      outDir: resolve('out/renderer'), // 绝对路径：避免相对 root 解析产生垃圾目录
      target: 'chrome120',
      minify: true,
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          'site-notice': resolve('src/renderer/site-notice.html'),
          'tool-window': resolve('src/renderer/tool-window.html')
        },
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/');
            if (!normalized.includes('/node_modules/')) return;
            if (normalized.includes('/node_modules/katex/')) return 'vendor-katex';
            if (normalized.includes('/node_modules/prismjs/')) return 'vendor-prism';
            if (
              normalized.includes('/node_modules/vue/') ||
              normalized.includes('/node_modules/@vue/')
            ) {
              return 'vendor-vue';
            }
          }
        }
      }
    },
    resolve: {
      alias: {
        '@': resolve('src/renderer/src')
      }
    },
    server: {
      // host 默认 'localhost' 时 Vite 只绑一个地址族（本机为 ::1），Electron 解析到 127.0.0.1 就白屏；固定 IPv4 回环
      host: '127.0.0.1',
      port: 5173
      // API 转发见上面的 devApiProxyPlugin（端口运行时可变，不能用静态 target）
    }
  }
});
