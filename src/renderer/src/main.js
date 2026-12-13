import { createApp, nextTick } from 'vue';
// 全局样式入口须先于 App.vue：确保主题、令牌与 :where() reset 先于任何组件样式加载。
import './css/index.css';
import App from './App.vue';
// v-html 代码块样式（保持在组件样式之后压过旧规则）→ 第三方数学排版。
import './css/code-block.css';
import 'katex/dist/katex.min.css';
// 桌面窗口外壳（圆角/描边）：必须排在 index.css 之后，覆盖 html/body 的背景。
import './css/app-frame.css';

// 桌面窗口外壳：Electron 5.x 基座同样是无边框窗口，四角与描边由 app-frame.css 裁出。
const isElectronShell = window.__7FA4_ELECTRON__ === true;
const isDesktopShell = isElectronShell;
const isWindowsShell = isDesktopShell && /Windows/i.test(navigator.userAgent);
if (isWindowsShell) {
  document.documentElement.classList.add('app-frame');
  const syncMaximized = (maximized) => {
    document.documentElement.classList.toggle('is-maximized', !!maximized);
  };
  try {
    window.api?.windowIsMaximized?.().then(syncMaximized, () => {});
    window.api?.onWindowMaximized?.(syncMaximized);
  } catch {
    // 外壳接口缺失时保持默认圆角即可，不影响启动
  }
}


// 网页版运行时（window.api + 浏览器引擎后端）必须在挂载前装好：
// 组件 setup / onMounted 会立刻读 window.api，晚装会拿到 undefined。
// 用 define 常量而非运行期判断，桌面 bundle 里这段在构建期就被摇掉（__7FA4_WEB_BUILD__=false）。
const isAndroidCapacitor =
  !isElectronShell && (
    (typeof window.Capacitor !== 'undefined' && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) ||
    window.__7FA4_PLATFORM__ === 'android' ||
    (window.__7FA4_RPC__ && window.__7FA4_RPC__.platform === 'android')
  );
if (typeof __7FA4_WEB_BUILD__ !== 'undefined' && __7FA4_WEB_BUILD__) {
  const { installWebRuntime } = await import('./platform/web-bootstrap.js');
  installWebRuntime();
} else if (isAndroidCapacitor) {
  // Android Capacitor 复用 electron-vite build（__7FA4_WEB_BUILD__=false），必须在运行期挂载 web-api + web-engine。
  const { installWebRuntime } = await import('./platform/web-bootstrap.js');
  installWebRuntime({ android: true });
}

// Electron 桌面壳（5.x 基座）：window.api / window.api.engine 由 preload 注入，
// 引擎跑在主进程 JS，渲染层经 IPC（engine:rpc / engine:event:*）通信。
if (isElectronShell) {
  const { installElectronRuntime } = await import('./platform/electron-bootstrap.js');
  installElectronRuntime();
}

const app = createApp(App);

// 全局自动聚焦指令：任何 v-if 打开（挂载）的输入框自动捕捉光标，与画图工具文本框一致。
// 用于解决 Linux 桌面壳下打开输入框后无法直接选中/输入的问题。
app.directive('autofocus', {
  mounted(el) {
    // 确保元素已真正插入 DOM 后再聚焦；Linux 下窗口未聚焦时用 rAF 重试一次
    nextTick(() => {
      try { el.focus?.(); } catch {}
      requestAnimationFrame(() => {
        try { if (document.activeElement !== el) el.focus?.(); } catch {}
      });
    });
  }
});

app.mount('#app');
