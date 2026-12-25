'use strict';

const fsCb = require('fs');
const path = require('path');

// ========== #19 文件消息拖出保存 ==========
const DRAG_TMP_TTL_MS = 10 * 60 * 1000;
const DRAG_MAX_BYTES = 128 * 1024 * 1024;

function sanitizeDragFileName(rawName) {
  const segments = String(rawName || 'file').split(/[\\/]+/).filter(Boolean);
  const tail = segments.length ? segments[segments.length - 1] : 'file';
  const safeChars = tail.replace(/[\0<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const cleaned = safeChars.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  if (cleaned.length <= 180) return cleaned;
  const ext = path.extname(cleaned).slice(0, 24);
  const stem = cleaned.slice(0, Math.max(1, 180 - ext.length));
  return stem + ext;
}

function createFileDrag({
  app,
  nativeImage,
  ipcMain,
  isAllowedSender,
  getCachedNativeImage,
  getAppIconPath,
  filesCacheDir,
}) {
  let cachedDragIcon = null;

  function dragTempRoot() {
    return path.join(app.getPath('temp'), '7fa4-chat-drag');
  }

  function cleanupDragTempDir({ all = false } = {}) {
    try {
      const root = dragTempRoot();
      if (all) {
        fsCb.rmSync(root, { recursive: true, force: true });
        return;
      }
      if (!fsCb.existsSync(root)) return;
      const now = Date.now();
      for (const name of fsCb.readdirSync(root)) {
        const p = path.join(root, name);
        try {
          const st = fsCb.statSync(p);
          if (now - st.mtimeMs > DRAG_TMP_TTL_MS) {
            fsCb.rmSync(p, { recursive: true, force: true });
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function getDragIcon() {
    if (cachedDragIcon && !cachedDragIcon.isEmpty()) return cachedDragIcon;
    try {
      const img = getCachedNativeImage(getAppIconPath());
      if (img && !img.isEmpty()) {
        cachedDragIcon = img.resize({ width: 32, height: 32 });
        return cachedDragIcon;
      }
    } catch { /* fallback below */ }
    // 1x1 transparent PNG fallback so startDrag always receives a valid non-empty NativeImage
    const fallbackPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    cachedDragIcon = nativeImage.createFromBuffer(fallbackPng);
    return cachedDragIcon;
  }

  ipcMain.on('start-file-drag', (event, payload) => {
    if (!isAllowedSender(event, 'main')) return;
    if (!payload || typeof payload !== 'object') return;
    const rawPath = typeof payload.path === 'string' ? payload.path : '';
    if (rawPath) {
      try {
        const resolved = path.resolve(rawPath);
        const cacheRoot = path.resolve(filesCacheDir());
        if (resolved.startsWith(cacheRoot + path.sep) && fsCb.existsSync(resolved)) {
          event.sender.startDrag({ file: resolved, icon: getDragIcon() });
        }
      } catch (err) {
        console.warn('[Drag] 拖出缓存文件失败:', err && err.message);
      }
      return;
    }
    const rawB64 = typeof payload.dataB64 === 'string' ? payload.dataB64 : '';
    if (!rawB64) return;
    const cleanB64 = rawB64.replace(/^data:[^;,]+;base64,/i, '');
    try {
      const buf = Buffer.from(cleanB64, 'base64');
      if (!buf.length || buf.length > DRAG_MAX_BYTES) return;
      cleanupDragTempDir();
      const root = dragTempRoot();
      fsCb.mkdirSync(root, { recursive: true });
      const dragDir = fsCb.mkdtempSync(path.join(root, 'd-'));
      const safeName = sanitizeDragFileName(payload.name);
      const filePath = path.join(dragDir, safeName);
      if (!path.resolve(filePath).startsWith(path.resolve(dragDir) + path.sep)) return;
      fsCb.writeFileSync(filePath, buf);
      event.sender.startDrag({ file: filePath, icon: getDragIcon() });
    } catch (err) {
      console.warn('[Drag] 启动文件拖出失败:', err && err.message);
    }
  });

  return {
    dragTempRoot,
    cleanupDragTempDir,
    sanitizeDragFileName,
    getDragIcon,
  };
}

module.exports = {
  DRAG_TMP_TTL_MS,
  DRAG_MAX_BYTES,
  sanitizeDragFileName,
  createFileDrag,
};
