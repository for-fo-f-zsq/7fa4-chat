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
const isWindowsShell = isElectronShell && /Windows/i.test(navigator.userAgent);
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

const isAndroidBuild =
  typeof __7FA4_PLATFORM__ !== 'undefined' && __7FA4_PLATFORM__ === 'android';

const isAndroidCapacitor =
  !isElectronShell && (
    isAndroidBuild ||
    (typeof window.Capacitor !== 'undefined' &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform()) ||
    window.__7FA4_PLATFORM__ === 'android' ||
    (window.__7FA4_RPC__ && window.__7FA4_RPC__.platform === 'android')
  );

const isWebBuild =
  typeof __7FA4_WEB_BUILD__ !== 'undefined' && __7FA4_WEB_BUILD__;

// 使用 async bootstrap 而非顶层 await，兼容 Android es2020 构建目标。
async function bootstrap() {
  if (isElectronShell) {
    const { installElectronRuntime } = await import('./platform/electron-bootstrap.js');
    installElectronRuntime();
  } else if (isAndroidCapacitor) {
    const { installAndroidRuntime } = await import('./platform/android-bootstrap.js');
    installAndroidRuntime();
  } else if (isWebBuild || !window.api) {
    const { installWebRuntime } = await import('./platform/web-bootstrap.js');
    installWebRuntime();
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

  // 桌面原生右键菜单策略：禁止界面外壳弹出浏览器默认菜单，仅对可编辑控件、链接、显式放行节点或已选文本保留。
  // 冒泡阶段监听且跳过已 defaultPrevented 的事件，确保不干扰 Vue 组件自身的 @contextmenu.prevent。
  const ALLOW_CONTEXT_MENU_SELECTOR =
    "input, textarea, [contenteditable='true'], [contenteditable=''], a[href], [data-allow-contextmenu]";
  document.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return;
    const target = e.target instanceof Element ? e.target : e.target?.parentElement;
    if (target?.closest?.(ALLOW_CONTEXT_MENU_SELECTOR)) return;
    if (window.getSelection?.()?.toString()?.trim()) return;
    e.preventDefault();
  });

  app.mount('#app');
}

bootstrap();
