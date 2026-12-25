'use strict';

const fs = require('fs').promises;
const fsSync = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { writeFileAtomic } = require('../lib/fs-atomic');
const { isPrivateTargetUrl } = require('../lib/net-guard');
const { mimeFromPath, inferCacheExt } = require('../lib/mime');

const SAFE_OPEN_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.txt', '.md', '.csv', '.json', '.xml', '.log',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif',
  '.mp3', '.wav', '.m4a', '.ogg', '.webm', '.flac',
  '.mp4', '.mov', '.mkv', '.avi',
  '.zip', '.7z', '.rar', '.tar', '.gz',
]);
const MAX_REMOTE_FILE_BYTES = 32 * 1024 * 1024;
const SAVE_FILE_TO_MAX_BYTES = 32 * 1024 * 1024;
const CAMERA_IMG_RE = /\.(jpe?g|png|heic|webp|bmp)$/i;

const MD_EXPORT_STYLE = `
* { box-sizing: border-box; margin: 0; padding: 0; }
body { width: 900px; padding: 28px; background: #ffffff; color: #1a1a2e;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif;
  font-size: 14px; line-height: 1.7; overflow: hidden; }
#content { width: 100%; }
#content h1, #content h2, #content h3, #content h4, #content h5, #content h6 {
  color: #1a1a2e; margin: 1em 0 0.5em; line-height: 1.3; }
#content h1 { font-size: 1.7em; border-bottom: 1px solid #e2e4e8; padding-bottom: 0.3em; }
#content h2 { font-size: 1.4em; border-bottom: 1px solid #e2e4e8; padding-bottom: 0.25em; }
#content h3 { font-size: 1.2em; }
#content p { margin: 0.6em 0; }
#content ul, #content ol { padding-left: 1.6em; margin: 0.6em 0; }
#content li { margin: 0.2em 0; }
#content a { color: #2b6cb0; }
#content blockquote { border-left: 3px solid #d0d2d8; padding-left: 12px; margin: 0.8em 0; color: #5a5c66; }
#content code { background: #eef0f3; padding: 2px 6px; border-radius: 4px;
  font-family: Consolas, Monaco, monospace; font-size: 0.9em; color: inherit; }
#content pre { background: #f6f8fa; padding: 12px 14px; border-radius: 8px;
  overflow-x: auto; margin: 0.8em 0; color: #24292e; }
#content pre code { background: transparent; padding: 0; }
#content table { border-collapse: collapse; margin: 0.8em 0; }
#content th, #content td { border: 1px solid #e2e4e8; padding: 6px 12px; }
#content th { background: #f2f4f7; }
#content img { max-width: 100%; }
#content hr { border: none; border-top: 1px solid #e2e4e8; margin: 1.2em 0; }
`;

function sanitizeFileNameSegment(raw, fallback = 'file') {
  return String(raw || fallback).replace(/[\\/:*?"<>|\r\n\0]/g, '_').trim();
}

// 公网才允许取；域名要先解析，任一 A/AAAA 落在内网/环回/链路本地即拒绝（防 DNS 指向内网）。
// failClosed: true —— DNS 解析失败时拒绝远程下载。
async function isAllowedRemoteFileUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return false;
  return !(await isPrivateTargetUrl(s, { failClosed: true }));
}

async function readCapturedPhoto(filePath) {
  const buf = await fs.readFile(filePath);
  return {
    success: true,
    name: path.basename(filePath),
    path: filePath,
    size: buf.length,
    data: buf.toString('base64'),
    mime: mimeFromPath(filePath, 'image/jpeg'),
  };
}

function findNewestPhoto(before, current, beforeTime) {
  let newest = null;
  for (const [abs, mtime] of current) {
    if (before.has(abs)) continue;
    if (mtime < beforeTime - 5000) continue;
    if (!newest || mtime > newest[1]) newest = [abs, mtime];
  }
  return newest;
}

function registerFilesIpc({
  app,
  dialog,
  session,
  net,
  shell,
  BrowserWindow,
  handleAllowedIpc,
  handleMainIpc,
  getMainWindow,
  getServerId,
  OFFICIAL_SERVER_ID,
  katexCssPath,
}) {
  // 工具类「直接写回原文件」的路径白名单：只有本进程曾通过保存/打开对话框返回给渲染层的路径才可直写
  const writableFilePaths = new Set();
  const cameraWaiters = new Set();

  function senderBrowserWindow(event) {
    const win = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    if (win && !win.isDestroyed()) return win;
    const mainWindow = getMainWindow();
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  }

  function filesCacheDir() {
    const dir = path.join(app.getPath('userData'), 'files-cache', getServerId() || OFFICIAL_SERVER_ID);
    fsSync.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function buildCacheFileName(urlHash, rawName, ext) {
    if (rawName && rawName !== 'file') {
      const base = rawName.slice(0, 80);
      return path.extname(base) ? `${urlHash}-${base}` : `${urlHash}-${base}${ext}`;
    }
    return `${urlHash}${ext}`;
  }

  async function ensureCachedRemoteFile(rawUrl, suggestedName, mime) {
    const urlStr = String(rawUrl || '').trim();
    if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) {
      return { ok: false, error: '无效或不允许的文件地址' };
    }
    const rawName = sanitizeFileNameSegment(suggestedName || 'file', 'file');
    const urlHash = crypto.createHash('sha256').update(urlStr).digest('hex').slice(0, 24);
    const cacheDir = filesCacheDir();
    let ext = inferCacheExt(rawName, mime);
    let filePath = path.join(cacheDir, buildCacheFileName(urlHash, rawName, ext));
    if (!fsSync.existsSync(filePath)) {
      const res = await session.defaultSession.fetch(urlStr, { method: 'GET' });
      if (!res || !res.ok) return { ok: false, error: `获取文件失败（HTTP ${res ? res.status : '?'}）` };
      const cl = Number((res.headers && res.headers.get && res.headers.get('content-length')) || 0);
      if (cl > MAX_REMOTE_FILE_BYTES) return { ok: false, error: '文件超过 32MB 上限' };
      const resMime = (res.headers && res.headers.get && (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()) || '';
      ext = inferCacheExt(rawName, resMime || mime);
      filePath = path.join(cacheDir, buildCacheFileName(urlHash, rawName, ext));
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_REMOTE_FILE_BYTES) return { ok: false, error: '文件超过 32MB 上限' };
      await writeFileAtomic(filePath, buf);
    }
    return { ok: true, path: filePath };
  }

  handleAllowedIpc('select-file', ['main', 'tool'], async (event) => {
    const parent = senderBrowserWindow(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, { properties: ['openFile'], title: '选择要发送的文件' });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    try {
      const buf = await fs.readFile(filePaths[0]);
      writableFilePaths.add(filePaths[0]);
      return {
        success: true,
        name: path.basename(filePaths[0]),
        path: filePaths[0],
        size: buf.length,
        data: buf.toString('base64'),
        mime: mimeFromPath(filePaths[0], 'application/octet-stream'),
      };
    } catch (e) { return { success: false, error: e.message }; }
  }, 'files.read');

  handleAllowedIpc('select-image', ['main', 'tool'], async (event) => {
    const parent = senderBrowserWindow(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
      properties: ['openFile'],
      title: '选择表情图片',
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'ico'] }],
    });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    try {
      const buf = await fs.readFile(filePaths[0]);
      writableFilePaths.add(filePaths[0]);
      return {
        success: true,
        name: path.basename(filePaths[0]),
        path: filePaths[0],
        size: buf.length,
        data: buf.toString('base64'),
        mime: mimeFromPath(filePaths[0], 'image/png'),
      };
    } catch (e) { return { success: false, error: e.message }; }
  }, 'files.read');

  handleMainIpc('cancel-camera', async () => {
    for (const w of [...cameraWaiters]) w.canceled = true;
    return { success: true };
  });

  // 拍照：调系统相机应用取图，按图片目录差集与窗口失焦/回焦判定结果
  handleMainIpc('launch-camera', async () => {
    const home = os.homedir();
    const dirs = process.platform === 'win32'
      ? [path.join(home, 'Pictures'), path.join(home, 'Pictures', 'Camera Roll'), path.join(home, 'Desktop')]
      : process.platform === 'darwin'
        ? [path.join(home, 'Pictures'), path.join(home, 'Pictures', 'Photo Booth Library'), path.join(home, 'Desktop')]
        : [path.join(home, 'Pictures'), path.join(home, 'Desktop')];

    const listImages = async () => {
      const set = new Map();
      for (const d of dirs) {
        try {
          for (const n of await fs.readdir(d)) {
            if (!CAMERA_IMG_RE.test(n)) continue;
            const abs = path.join(d, n);
            try {
              const st = await fs.stat(abs);
              if (st.isFile()) set.set(abs, st.mtimeMs);
            } catch { /* skip unreadable */ }
          }
        } catch { /* skip missing dir */ }
      }
      return set;
    };

    const before = await listImages();
    const beforeTime = Date.now();
    try {
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', 'microsoft.windows.camera:'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', 'Photo Booth'], { detached: true, stdio: 'ignore' }).unref();
      } else {
        return { success: false, error: '当前系统请用「文件」选择图片' };
      }
    } catch (e) {
      return { success: false, error: '打开相机失败：' + (e.message || '') };
    }

    const win = getMainWindow();
    const waiter = { blurred: false, refocused: false, canceled: false };
    cameraWaiters.add(waiter);
    const onBlur = () => { waiter.blurred = true; };
    const onFocus = () => { waiter.refocused = true; };
    if (win && !win.isDestroyed()) {
      win.on('blur', onBlur);
      win.on('focus', onFocus);
    }
    const done = (v) => {
      cameraWaiters.delete(waiter);
      if (win && !win.isDestroyed()) {
        win.removeListener('blur', onBlur);
        win.removeListener('focus', onFocus);
      }
      return v;
    };

    const DEADLINE = Date.now() + 90000;
    while (Date.now() < DEADLINE) {
      await new Promise((r) => setTimeout(r, 1000));
      if (waiter.canceled) return done({ success: false, canceled: true });
      const newest = findNewestPhoto(before, await listImages(), beforeTime);
      if (newest) {
        try {
          return done(await readCapturedPhoto(newest[0]));
        } catch (e) {
          return done({ success: false, error: '读取照片失败：' + (e.message || '') });
        }
      }
      if (waiter.blurred && waiter.refocused) {
        await new Promise((r) => setTimeout(r, 1200));
        const late = findNewestPhoto(before, await listImages(), beforeTime);
        if (late) {
          try {
            return done(await readCapturedPhoto(late[0]));
          } catch { /* fall through to canceled */ }
        }
        return done({ success: false, canceled: true });
      }
    }
    return done({ success: false, canceled: true });
  });

  handleAllowedIpc('download-file', ['main', 'tool'], async (event, base64Data, suggestedName) => {
    try {
      const parent = senderBrowserWindow(event);
      const { canceled, filePath: savePath } = await dialog.showSaveDialog(parent, { defaultPath: suggestedName || 'download' });
      if (canceled || !savePath) return { success: false, canceled: true };
      await fs.writeFile(savePath, Buffer.from(base64Data, 'base64'));
      writableFilePaths.add(savePath);
      return { success: true, path: savePath };
    } catch (e) { return { success: false, error: e.message }; }
  }, 'files.write');

  handleMainIpc('file-cache-fetch', async (event, payload) => {
    try {
      const rawUrl = String((payload && payload.url) || '').trim();
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return { ok: false, error: '无效的文件 URL' };
      const rawName = sanitizeFileNameSegment(payload && payload.name, '');
      const urlHash = crypto.createHash('sha256').update(rawUrl).digest('hex').slice(0, 24);
      const reqMime = String((payload && payload.mime) || '').split(';')[0].trim().toLowerCase();
      const cacheDir = filesCacheDir();
      const hintedExt = inferCacheExt(rawName, reqMime);
      const hintedPath = path.join(cacheDir, buildCacheFileName(urlHash, rawName, hintedExt));
      if (hintedExt && fsSync.existsSync(hintedPath)) {
        const buf = await fs.readFile(hintedPath);
        return { ok: true, path: hintedPath, cached: true, dataUrl: `data:${reqMime || 'application/octet-stream'};base64,${buf.toString('base64')}` };
      }
      const res = await session.defaultSession.fetch(rawUrl, { method: 'GET' });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res ? res.status : '?'}` };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 16 * 1024 * 1024) return { ok: false, error: '文件超过 16MB 缓存上限' };
      const resMime = (res.headers && res.headers.get && (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()) || '';
      const mime = resMime || reqMime || 'application/octet-stream';
      const filePath = path.join(cacheDir, buildCacheFileName(urlHash, rawName, inferCacheExt(rawName, mime)));
      await writeFileAtomic(filePath, buf);
      return { ok: true, path: filePath, cached: false, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '缓存文件失败' };
    }
  });

  handleMainIpc('show-item-in-folder', async (event, targetPath) => {
    try {
      const p = path.resolve(String(targetPath || ''));
      const cacheRoot = path.resolve(app.getPath('userData'), 'files-cache');
      const dlRoot = path.resolve(app.getPath('downloads'));
      if (!p.startsWith(cacheRoot + path.sep) && !p.startsWith(dlRoot + path.sep)) {
        return { success: false, error: '不允许打开该目录' };
      }
      if (!fsSync.existsSync(p)) return { success: false, error: '文件不存在' };
      shell.showItemInFolder(p);
      return { success: true };
    } catch (e) {
      return { success: false, error: (e && e.message) || '打开文件夹失败' };
    }
  });

  handleMainIpc('download-file-from-url', async (event, rawUrl, suggestedName) => {
    try {
      const urlStr = String(rawUrl || '').trim();
      if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) return { success: false, error: '无效或不允许的文件地址' };
      const safeName = sanitizeFileNameSegment(suggestedName || 'download', 'download') || 'download';
      const resDlg = await dialog.showSaveDialog(getMainWindow(), { defaultPath: path.join(app.getPath('downloads'), safeName) });
      if (resDlg.canceled || !resDlg.filePath) return { success: false, canceled: true };
      const res = await session.defaultSession.fetch(urlStr, { method: 'GET' });
      if (!res || !res.ok) return { success: false, error: `下载失败（HTTP ${res ? res.status : '?'}）` };
      const cl = Number((res.headers && res.headers.get && res.headers.get('content-length')) || 0);
      if (cl > MAX_REMOTE_FILE_BYTES) return { success: false, error: '文件超过 32MB 下载上限' };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_REMOTE_FILE_BYTES) return { success: false, error: '文件超过 32MB 下载上限' };
      await writeFileAtomic(resDlg.filePath, buf);
      return { success: true, path: resDlg.filePath };
    } catch (e) {
      return { success: false, error: (e && e.message) || '下载失败' };
    }
  });

  handleMainIpc('open-file-from-url', async (event, rawUrl, suggestedName, mime) => {
    try {
      const urlStr = String(rawUrl || '').trim();
      if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) return { success: false, error: '无效或不允许的文件地址' };
      const cached = await ensureCachedRemoteFile(urlStr, suggestedName, mime);
      if (!cached.ok) return { success: false, error: cached.error };
      const filePath = cached.path;
      if (!SAFE_OPEN_EXTS.has(path.extname(filePath).toLowerCase())) {
        shell.showItemInFolder(filePath);
        return { success: true, path: filePath, revealed: true, message: '出于安全考虑，已定位到文件所在位置，请手动确认后打开' };
      }
      const openErr = await shell.openPath(filePath);
      if (openErr) return { success: false, error: openErr, path: filePath };
      return { success: true, path: filePath };
    } catch (e) {
      return { success: false, error: (e && e.message) || '打开文件失败' };
    }
  });

  handleMainIpc('cache-file-from-url', async (event, rawUrl, suggestedName, mime) => {
    try {
      const cached = await ensureCachedRemoteFile(String(rawUrl || '').trim(), suggestedName, mime);
      return cached.ok ? { success: true, path: cached.path } : { success: false, error: cached.error };
    } catch (e) {
      return { success: false, error: (e && e.message) || '缓存文件失败' };
    }
  });

  handleMainIpc('open-downloaded-file', async (event, base64Data, suggestedName) => {
    try {
      const downloadsDir = app.getPath('downloads');
      await fs.mkdir(downloadsDir, { recursive: true });
      const rawName = path.basename(String(suggestedName || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download';
      const parsed = path.parse(rawName);
      const buf = Buffer.from(String(base64Data || ''), 'base64');
      let targetPath = path.join(downloadsDir, rawName);
      for (let idx = 1; idx < 100; idx++) {
        try {
          const st = await fs.stat(targetPath);
          if (st.size === buf.length && (await fs.readFile(targetPath)).equals(buf)) break;
          targetPath = path.join(downloadsDir, `${parsed.name} (${idx})${parsed.ext}`);
        } catch { break; }
      }
      await fs.writeFile(targetPath, buf);
      const openErr = await shell.openPath(targetPath);
      if (openErr) return { success: false, path: targetPath, error: openErr };
      return { success: true, path: targetPath };
    } catch (e) { return { success: false, error: e.message }; }
  });

  handleAllowedIpc('download-url', ['main', 'tool'], async (event, url, suggestedName) => {
    try {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return { success: false, error: '地址无效' };
      const parent = senderBrowserWindow(event);
      const { canceled, filePath: savePath } = await dialog.showSaveDialog(parent, { defaultPath: suggestedName || 'download' });
      if (canceled || !savePath) return { success: false, canceled: true };
      const res = await net.fetch(url);
      if (!res.ok) return { success: false, error: 'HTTP ' + res.status };
      const buf = Buffer.from(await res.arrayBuffer());
      await fs.writeFile(savePath, buf);
      writableFilePaths.add(savePath);
      return { success: true, path: savePath, size: buf.length };
    } catch (e) { return { success: false, error: (e && e.message) || '下载失败' }; }
  }, 'files.write');

  handleAllowedIpc('save-file-to', ['main', 'tool'], async (event, filePath, base64Data) => {
    try {
      if (typeof filePath !== 'string' || !filePath || !path.isAbsolute(filePath) || !writableFilePaths.has(filePath)) {
        return { success: false, unsupported: true };
      }
      if (typeof base64Data !== 'string' || !base64Data) return { success: false, error: '文件内容为空' };
      if (Math.floor((base64Data.length / 4) * 3) > SAVE_FILE_TO_MAX_BYTES) {
        return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' };
      }
      const buf = Buffer.from(base64Data, 'base64');
      if (buf.length > SAVE_FILE_TO_MAX_BYTES) {
        return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' };
      }
      await fs.writeFile(filePath, buf);
      return { success: true, path: filePath, size: buf.length };
    } catch (e) { return { success: false, error: e.message }; }
  }, 'files.write');

  handleAllowedIpc('export-markdown-png', ['main', 'tool'], async (event, suggestedName, html) => {
    let exportWin = null;
    let tmpHtml = null;
    try {
      if (typeof html !== 'string' || !html) throw new Error('内容无效');
      const defName = (typeof suggestedName === 'string' && suggestedName) ? suggestedName.replace(/\.(md|markdown)$/i, '.png') : 'export.png';
      const parent = senderBrowserWindow(event);
      const { canceled, filePath: outPath } = await dialog.showSaveDialog(parent, {
        defaultPath: defName,
        filters: [{ name: 'PNG 图片', extensions: ['png'] }],
      });
      if (canceled || !outPath) return { success: false, canceled: true };
      const katexCssUrl = pathToFileURL(katexCssPath).href;
      const template = `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${katexCssUrl}"><style>${MD_EXPORT_STYLE}</style></head><body><div id="content"></div></body></html>`;
      tmpHtml = path.join(app.getPath('temp'), `7fa4-md-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
      await fs.writeFile(tmpHtml, template, 'utf8');
      exportWin = new BrowserWindow({
        width: 956,
        height: 600,
        show: false,
        frame: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          paintWhenInitiallyHidden: true,
          backgroundThrottling: false,
        },
      });
      await exportWin.loadFile(tmpHtml);
      await exportWin.webContents.executeJavaScript(`document.getElementById('content').innerHTML = ${JSON.stringify(html)};`);
      await new Promise((r) => setTimeout(r, 150));
      const dims = await exportWin.webContents.executeJavaScript(
        `JSON.stringify({ w: document.getElementById('content').scrollWidth, h: document.documentElement.scrollHeight })`,
      );
      const { w, h } = JSON.parse(dims);
      exportWin.setContentSize(Math.max(Math.round(w + 56), 1), Math.max(Math.round(h), 1));
      await new Promise((r) => setTimeout(r, 150));
      const image = await exportWin.webContents.capturePage({ x: 0, y: 0, width: Math.round(w + 56), height: Math.round(h) });
      if (image.isEmpty()) throw new Error('截图失败');
      await fs.writeFile(outPath, image.toPNG());
      return { success: true, path: outPath };
    } catch (e) {
      return { success: false, error: e.message || '导出失败' };
    } finally {
      if (exportWin && !exportWin.isDestroyed()) exportWin.destroy();
      if (tmpHtml) { try { await fs.unlink(tmpHtml); } catch {} }
    }
  }, 'files.write');

  return { filesCacheDir, senderBrowserWindow };
}

module.exports = {
  SAFE_OPEN_EXTS,
  MAX_REMOTE_FILE_BYTES,
  SAVE_FILE_TO_MAX_BYTES,
  isAllowedRemoteFileUrl,
  registerFilesIpc,
};
