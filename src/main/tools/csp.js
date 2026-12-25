'use strict';

// ============================================================================
// 动态 CSP 构建与工具 manifest window 字段规范化
// ============================================================================

function sanitizeCspToken(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[;'"\r\n\s]/.test(trimmed)) return null;
  return trimmed;
}

function buildToolCsp(manifest) {
  const scriptParts = ["'self'"];
  const imgParts = ["'self'", 'data:', 'blob:'];
  const fontParts = ["'self'"];
  const connectParts = ["'self'", 'data:', 'blob:'];
  const frameParts = ["'self'"];
  if (manifest) {
    if (manifest.csp && manifest.csp.inlineScript) scriptParts.push("'unsafe-inline'");
    if (manifest.csp && manifest.csp.wasm) scriptParts.push("'wasm-unsafe-eval'");
    if (manifest.csp && manifest.csp.dataFont) fontParts.push('data:');
    for (const domain of (manifest.networkDomains || [])) {
      const clean = sanitizeCspToken(domain);
      if (clean) {
        connectParts.push(clean);
        imgParts.push(clean);
      }
    }
    for (const iframeSrc of ((manifest.csp && manifest.csp.iframe) || [])) {
      const clean = sanitizeCspToken(iframeSrc);
      if (clean) frameParts.push(clean);
    }
  }
  return [
    "default-src 'self'",
    `script-src ${scriptParts.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgParts.join(' ')}`,
    `font-src ${fontParts.join(' ')}`,
    `connect-src ${connectParts.join(' ')}`,
    `frame-src ${frameParts.join(' ')}`
  ].join('; ');
}

/** 工具窗口尺寸合法区间：低于 120px 无实际可用性，高于 10000px 视为写错。 */
const TOOL_WINDOW_SIZE_MIN = 120;
const TOOL_WINDOW_SIZE_MAX = 10000;
const TOOL_WINDOW_POS_MAX = 20000;
/** window 中按布尔透传的开关字段（非法类型直接丢弃，由 tool-windows.js 用默认值）。 */
const TOOL_WINDOW_BOOL_FIELDS = [
  'transparent',
  'frame',
  'alwaysOnTop',
  'skipTaskbar',
  'visibleOnAllWorkspaces',
  'resizable',
  'startHidden'
];

function normalizeWindowSize(value) {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value.trim()) : NaN);
  if (!Number.isFinite(n)) return null;
  return Math.min(TOOL_WINDOW_SIZE_MAX, Math.max(TOOL_WINDOW_SIZE_MIN, Math.round(n)));
}

function normalizeWindowPosition(value) {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value.trim()) : NaN);
  if (!Number.isFinite(n)) return null;
  return Math.min(TOOL_WINDOW_POS_MAX, Math.max(-TOOL_WINDOW_POS_MAX, Math.round(n)));
}

/**
 * 规范化工具 manifest 的 window 字段（P1-10）。
 *
 * 5.1.0 迭代里 getToolManifestSync 把 window 白名单成 width/height/minWidth/minHeight/background，
 * 导致协议 §3.2 声明的 transparent/frame/alwaysOnTop/skipTaskbar/visibleOnAllWorkspaces/
 * resizable/x/y/startHidden 全部丢失（tool-windows.js 仍在消费这些字段，悬浮窗能力实际失效）。
 * 这里恢复透传，但**只放行协议声明的字段**并做类型/范围校验：
 *   - 尺寸类：number（或纯数字字符串）→ 收敛到 [120,10000]；非法丢弃该字段；
 *   - 坐标类：同上，收敛到 [-20000,20000]；非法丢弃；
 *   - 布尔类：仅 typeof boolean 时透传；
 *   - preferredWidth / preferredHeight 作为 5.0.0 别名映射到 width / height。
 * 返回值恒为对象，保持 5.0.0 前端读 manifest.window.xxx 不报错的兼容性。
 */
function normalizeToolWindowConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};

  const width = normalizeWindowSize(src.width ?? src.preferredWidth);
  const height = normalizeWindowSize(src.height ?? src.preferredHeight);
  const minWidth = normalizeWindowSize(src.minWidth ?? src.min_width ?? src.preferredMinWidth);
  const minHeight = normalizeWindowSize(src.minHeight ?? src.min_height ?? src.preferredMinHeight);
  if (width != null) out.width = width;
  if (height != null) out.height = height;
  if (minWidth != null) out.minWidth = minWidth;
  if (minHeight != null) out.minHeight = minHeight;
  // 最小尺寸大于初始尺寸时 Electron 会忽略最小限制，这里取 min(初始, 最小) 保证生效。
  if (out.minWidth != null && out.width != null) out.minWidth = Math.min(out.minWidth, out.width);
  if (out.minHeight != null && out.height != null) out.minHeight = Math.min(out.minHeight, out.height);

  const x = normalizeWindowPosition(src.x);
  const y = normalizeWindowPosition(src.y);
  if (x != null) out.x = x;
  if (y != null) out.y = y;

  // background 历史上恒定透传布尔（5.0.0 前端依赖 !!window.background），保持兼容。
  out.background = !!src.background;
  for (const field of TOOL_WINDOW_BOOL_FIELDS) {
    if (typeof src[field] === 'boolean') out[field] = src[field];
  }
  return out;
}

module.exports = {
  sanitizeCspToken,
  buildToolCsp,
  normalizeToolWindowConfig
};
