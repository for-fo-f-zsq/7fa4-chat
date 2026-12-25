'use strict';

// ============================================================================
// 工具提交 / 更新投稿 / 我的投稿列表
// ============================================================================

const fsp = require('fs/promises');
const path = require('path');
const { createZipBuffer } = require('../lib/zip');

function createToolSubmissions(ctx) {
  const {
    net,
    getOjIdentity,
    readInstalledMeta,
    toolVersionDir,
    toolsStoreBase,
    getOjAuthHeaders,
    fetchStoreJson,
    TOOL_ID_RE,
    TOOL_MANIFEST_TIMEOUT,
    TOOL_FILE_TIMEOUT
  } = ctx;

  async function packInstalledToolZip(id) {
    const installed = await readInstalledMeta(id);
    if (!installed) throw new Error('工具未安装');
    const verDir = toolVersionDir(id, installed.version);
    const entries = [];
    async function walk(dir) {
      const list = await fsp.readdir(dir, { withFileTypes: true });
      for (const item of list) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) await walk(full);
        else if (item.isFile()) {
          const rel = path.relative(verDir, full).replace(/\\/g, '/');
          entries.push({ name: rel, data: await fsp.readFile(full) });
        }
      }
    }
    await walk(verDir);
    if (!entries.some((e) => e.name === 'manifest.json')) {
      const identity = typeof getOjIdentity === 'function' ? getOjIdentity() : null;
      const rawAuthor = Number(installed.author);
      const authorUid = Number.isFinite(rawAuthor) && rawAuthor > 0
        ? Math.floor(rawAuthor)
        : (identity && Number(identity.uid) > 0 ? Math.floor(Number(identity.uid)) : 0);
      const synthManifest = {
        id: installed.id || id,
        name: installed.name || id,
        summary: installed.summary || installed.desc || '',
        description: installed.description || installed.desc || '',
        version: installed.version || '1.0.0',
        author: authorUid,
        authorName: installed.authorName || '',
        category: installed.category || 'other',
        entry: installed.entry || 'index.html',
        icon: installed.icon || '',
        minAppVersion: installed.minAppVersion || '4.0.0',
        protocolVersion: installed.protocolVersion || 1,
        minProtocolVersion: installed.minProtocolVersion || '1.0',
        singleInstance: installed.singleInstance !== false,
        background: !!installed.background,
        window: installed.window || { width: 960, height: 680, minWidth: 480, minHeight: 360 },
        permissions: Array.isArray(installed.permissions) ? installed.permissions : [],
        network: installed.network || { enabled: false, domains: [] },
        csp: installed.csp || { inlineScript: false, wasm: false, iframe: [], dataFont: false },
        actions: Array.isArray(installed.actions) ? installed.actions : [],
        changelog: installed.changelog || ''
      };
      entries.push({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(synthManifest, null, 2), 'utf8')
      });
    }
    return createZipBuffer(entries);
  }

  async function submitTool(idOrOpts, isUpdate) {
    let zipBuf;
    try {
      if (idOrOpts && typeof idOrOpts === 'object' && (idOrOpts.zipPath || idOrOpts.path)) {
        zipBuf = await fsp.readFile(String(idOrOpts.zipPath || idOrOpts.path));
      } else {
        const id = (idOrOpts && typeof idOrOpts === 'object') ? String(idOrOpts.id || idOrOpts.toolId || '') : String(idOrOpts || '');
        if (!TOOL_ID_RE.test(id)) return { success: false, error: '缺少 zip 文件路径或工具 ID' };
        zipBuf = await packInstalledToolZip(id);
      }
    } catch (e) {
      return { success: false, error: (e && e.message) || '打包工具失败' };
    }
    const url = `${toolsStoreBase()}/api/tools/submit`;
    try {
      const auth = await getOjAuthHeaders(url);
      const headers = { 'Content-Type': 'application/zip', ...auth };
      if (isUpdate !== undefined) headers['X-7FA4-Submit-Mode'] = isUpdate ? 'update' : 'create';
      const res = await net.fetch(url, {
        method: 'POST',
        headers,
        body: zipBuf,
        signal: AbortSignal.timeout(TOOL_FILE_TIMEOUT)
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      if (data && typeof data === 'object') {
        if (!res.ok && data.success !== false) {
          return { success: false, status: res.status, error: data.message || data.error || '提交失败' };
        }
        if (res.ok && data.success === undefined) data.success = data.ok !== undefined ? !!data.ok : true;
        return data;
      }
      return res.ok ? { success: true } : { success: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { success: false, error: (e && e.message) || '提交工具失败' };
    }
  }

  async function myToolSubmissions() {
    const url = `${toolsStoreBase()}/api/tools/my?t=${Date.now()}`;
    try {
      return await fetchStoreJson(url, TOOL_MANIFEST_TIMEOUT, true);
    } catch (e) {
      return { success: false, error: (e && e.message) || '获取投稿列表失败' };
    }
  }

  return {
    packInstalledToolZip,
    submitTool,
    myToolSubmissions
  };
}

module.exports = {
  createToolSubmissions
};
