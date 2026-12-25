'use strict';

// ============================================================================
// 工具商店 API、已安装元数据、权限判定、ZIP 安装/更新/本地导入/卸载
// ============================================================================

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { parseZipBuffer, isSafeZipRelPath } = require('../lib/zip');
const { normalizeToolWindowConfig } = require('./csp');

function createToolStore(ctx) {
  const {
    app,
    dialog,
    session,
    net,
    getToolWindowManager,
    getMainWindow,
    getSettings,
    getOjIdentity,
    writeFileAtomic,
    rmWithRetry,
    renameWithRetry,
    mkdirWithRetry,
    writeFileSynced,
    toolsRoot,
    toolsCatalogCacheFile,
    toolVersionDir,
    toolInstalledFile,
    toolDataFile,
    toolsStoreBase,
    withToolLock,
    clearToolKvCache,
    parseStringList,
    toolProtocol,
    TOOL_ID_RE,
    TOOL_VERSION_RE,
    TOOL_SHA256_RE,
    TOOL_MANIFEST_TIMEOUT,
    TOOL_FILE_TIMEOUT,
    MAX_ZIP_DOWNLOAD_BYTES
  } = ctx;

  const {
    PROTOCOL_VERSION,
    MANIFEST_VERSION,
    ERROR_CODES,
    compareSemver,
    canonicalPermission,
    permissionSatisfied,
    validateManifest,
    makeToolError
  } = toolProtocol;

  const isSafeToolRelPath = isSafeZipRelPath;
  const compareToolVersion = (a, b) => compareSemver(a, b);

  async function readInstalledMeta(id) {
    if (!TOOL_ID_RE.test(String(id))) return null;
    try {
      const meta = JSON.parse((await fsp.readFile(toolInstalledFile(id), 'utf8')).replace(/^\uFEFF/, ''));
      if (!meta || typeof meta !== 'object') return null;
      if (!TOOL_VERSION_RE.test(String(meta.version || ''))) return null;
      return meta;
    } catch {
      return null;
    }
  }

  function readInstalledMetaSync(id) {
    if (!TOOL_ID_RE.test(String(id))) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(toolInstalledFile(id), 'utf8').replace(/^\uFEFF/, ''));
      if (!meta || typeof meta !== 'object') return null;
      if (!TOOL_VERSION_RE.test(String(meta.version || ''))) return null;
      return meta;
    } catch {
      return null;
    }
  }

  function getToolManifestSync(id) {
    const installed = readInstalledMetaSync(id);
    if (!installed) return null;
    let manifestObj = null;
    try {
      const mPath = path.join(toolVersionDir(id, installed.version), 'manifest.json');
      const parsed = JSON.parse(fs.readFileSync(mPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifestObj = parsed;
    } catch { /* fallback to installed.json */ }
    const rawSrc = manifestObj || installed;
    const validated = validateManifest({ ...rawSrc, id: String(id), version: String(installed.version) });
    const src = validated.ok ? validated.manifest : rawSrc;
    const winObj = (src.window && typeof src.window === 'object')
      ? src.window
      : ((installed.window && typeof installed.window === 'object') ? installed.window : {});
    const netObj = (src.network && typeof src.network === 'object')
      ? src.network
      : ((installed.network && typeof installed.network === 'object') ? installed.network : {});
    const cspObj = (src.csp && typeof src.csp === 'object')
      ? src.csp
      : ((installed.csp && typeof installed.csp === 'object') ? installed.csp : {});
    const iframeRaw = cspObj.iframe;
    const iframe = Array.isArray(iframeRaw)
      ? parseStringList(iframeRaw)
      : (iframeRaw === true ? ['https:'] : []);
    return {
      manifestVersion: src.manifestVersion || MANIFEST_VERSION,
      id: String(id),
      name: String(src.name || installed.name || id),
      version: String(installed.version),
      entry: isSafeToolRelPath(String(src.entry || '')) ? String(src.entry) : (installed.entry || 'index.html'),
      window: normalizeToolWindowConfig(winObj),
      networkDomains: parseStringList(netObj.domains),
      csp: {
        inlineScript: !!(cspObj.inlineScript ?? cspObj.inline_script),
        wasm: !!cspObj.wasm,
        dataFont: !!(cspObj.dataFont ?? cspObj.data_font),
        iframe
      },
      permissions: parseStringList(src.permissions || installed.permissions),
      grantedPermissions: parseStringList(installed.grantedPermissions || src.permissions || installed.permissions),
      previousVersion: typeof installed.previousVersion === 'string' ? installed.previousVersion : null,
      protocolVersion: src.protocolVersion != null ? src.protocolVersion : PROTOCOL_VERSION,
      minProtocolVersion: typeof (src.minProtocolVersion || installed.minProtocolVersion) === 'string'
        ? String(src.minProtocolVersion || installed.minProtocolVersion).trim() || null
        : null
    };
  }

  function hasToolPermissionSync(id, permission) {
    const required = canonicalPermission(permission);
    if (!required) return false;
    if (required === 'theme' || required === 'storage' || required === 'logs' || required === 'window') {
      return true;
    }
    const installed = readInstalledMetaSync(id);
    if (!installed) return false;
    const hasExplicit = Array.isArray(installed.grantedPermissions) || Array.isArray(installed.permissions);
    const list = hasExplicit
      ? parseStringList(installed.grantedPermissions || installed.permissions)
      : parseStringList((getToolManifestSync(id) || {}).permissions);
    // 逐权限比对：files.read 不再等于 files.write；仅父级（files/clipboard）向下覆盖。
    return list.some((p) => permissionSatisfied(canonicalPermission(p), required));
  }

  async function hasToolPermission(id, permission) {
    return hasToolPermissionSync(id, permission);
  }

  function pickToolEntry(installed, preferred) {
    const files = Array.isArray(installed && installed.files)
      ? installed.files.map((f) => String(f.path || ''))
      : [];
    if (preferred && isSafeToolRelPath(String(preferred)) && (files.length === 0 || files.includes(String(preferred)))) {
      return String(preferred);
    }
    if (installed && isSafeToolRelPath(String(installed.entry || '')) && (files.length === 0 || files.includes(String(installed.entry)))) {
      return String(installed.entry);
    }
    if (files.includes('index.html')) return 'index.html';
    const html = files.find((p) => /\.html?$/i.test(p));
    return html || null;
  }

  // ---------- OJ Auth Headers for Store Developer Endpoints ----------
  async function getOjAuthHeaders(targetUrl) {
    const headers = {};
    if (session && session.defaultSession) {
      try {
        const cookies = await session.defaultSession.cookies.get({ url: targetUrl });
        if (cookies && cookies.length > 0) {
          headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        }
      } catch { /* ignore */ }
    }
    const identity = getOjIdentity ? await getOjIdentity() : null;
    if (identity && Number(identity.uid) > 0) {
      headers['X-OJ-Uid'] = String(identity.uid);
      if (identity.username) headers['X-OJ-Username'] = encodeURIComponent(String(identity.username));
    }
    return headers;
  }

  async function fetchStoreJson(url, timeoutMs = TOOL_MANIFEST_TIMEOUT, withAuth = false) {
    const headers = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
    if (withAuth) Object.assign(headers, await getOjAuthHeaders(url));
    const res = await net.fetch(url, {
      cache: 'no-store',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (!res.ok && data.error === undefined && data.message === undefined) {
        return { success: false, status: res.status, error: `HTTP ${res.status}` };
      }
      if (res.ok && data.success === undefined) {
        data.success = data.ok !== undefined ? !!data.ok : true;
      }
      if (!res.ok && data.success !== false) {
        data.success = false;
        data.error = data.message || data.error || `HTTP ${res.status}`;
        data.status = res.status;
      }
      return data;
    }
    if (!res.ok) return { success: false, status: res.status, error: `HTTP ${res.status}` };
    return { success: false, error: '响应不是有效 JSON' };
  }

  // ---------- Store Catalog / Detail / Install / Update / Local Import ----------
  async function fetchToolsManifest(opts = {}) {
    const q = opts && typeof opts.q === 'string' ? opts.q.trim() : '';
    const category = opts && typeof opts.category === 'string' ? opts.category.trim() : '';
    const sort = opts && typeof opts.sort === 'string' ? opts.sort.trim() : '';
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (category && category !== 'all') params.set('category', category);
    if (sort) params.set('sort', sort);
    params.set('t', String(Date.now()));
    const url = `${toolsStoreBase()}/api/tools/catalog?${params.toString()}`;
    const isUnfiltered = !q && (!category || category === 'all');

    try {
      const res = await net.fetch(url, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(TOOL_MANIFEST_TIMEOUT)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== 'object') throw new Error('商店目录格式异常');
      const items = Array.isArray(data.items)
        ? data.items
        : (Array.isArray(data.tools) ? data.tools : []);
      const payload = {
        success: true,
        tools: items,
        items,
        updatedAt: String(data.updatedAt || ''),
        cached: false
      };
      if (isUnfiltered) {
        await writeFileAtomic(toolsCatalogCacheFile(), JSON.stringify(payload)).catch(() => {});
      }
      return payload;
    } catch (e) {
      const errMsg = (e && e.message) || '获取商店目录失败';
      try {
        const cached = JSON.parse(await fsp.readFile(toolsCatalogCacheFile(), 'utf8'));
        if (cached && typeof cached === 'object') {
          cached.cached = true;
          cached.offlineError = errMsg;
          return cached;
        }
      } catch { /* no cache */ }
      return { success: false, tools: [], items: [], error: errMsg };
    }
  }

  async function fetchToolDetail(id) {
    const toolId = String(id || '');
    if (!TOOL_ID_RE.test(toolId)) return { success: false, error: '工具 ID 无效' };
    const url = `${toolsStoreBase()}/api/tools/${encodeURIComponent(toolId)}?t=${Date.now()}`;
    try {
      return await fetchStoreJson(url, TOOL_MANIFEST_TIMEOUT, false);
    } catch (e) {
      return { success: false, error: (e && e.message) || '获取工具详情失败' };
    }
  }

  function verifyAndCollectFiles(manifest, extracted, requireHashes) {
    const byPath = new Map(extracted.map((f) => [f.path, f]));
    const declared = Array.isArray(manifest.files) ? manifest.files : null;
    if (declared && declared.length > 0) {
      const verified = [];
      for (const item of declared) {
        if (!item || typeof item !== 'object') throw new Error('manifest.files 包含非对象条目');
        const rel = String(item.path || '');
        if (!isSafeToolRelPath(rel)) throw new Error(`manifest.files 路径非法：${rel}`);
        const actual = byPath.get(rel);
        if (!actual) throw new Error(`工具包缺少声明的文件：${rel}`);
        if (item.size !== undefined && Number(item.size) !== actual.size) {
          throw new Error(`文件大小校验失败：${rel}`);
        }
        if (item.sha256 !== undefined) {
          const sha = String(item.sha256).toLowerCase();
          if (!TOOL_SHA256_RE.test(sha) || actual.sha256 !== sha) {
            throw new Error(`SHA-256 校验失败：${rel}`);
          }
        } else if (requireHashes) {
          throw new Error(`商店包文件缺少 SHA-256：${rel}`);
        }
        verified.push(actual);
      }
      return verified;
    }
    if (requireHashes) throw new Error('商店工具包缺少完整性校验清单 (files)');
    return extracted;
  }

  async function installFromZipBytes(zipBuf, {
    source = 'store',
    requireHashes = true,
    allowDowngrade = false,
    grantedPermissions = null,
    fallbackMeta = null
  } = {}) {
    const root = toolsRoot();
    await mkdirWithRetry(root);
    const stagingDir = path.join(root, `.staging-zip-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    await mkdirWithRetry(stagingDir);

    try {
      const extracted = parseZipBuffer(zipBuf);
      for (const f of extracted) {
        const dest = path.resolve(stagingDir, ...f.path.split('/'));
        if (!dest.startsWith(stagingDir + path.sep)) throw new Error(`文件路径非法：${f.path}`);
        await mkdirWithRetry(path.dirname(dest));
        await writeFileSynced(dest, f.data);
      }

      const manifestEntry = extracted.find((f) => f.path === 'manifest.json');
      if (!manifestEntry) throw new Error('工具包缺少 manifest.json');
      let rawManifest;
      try { rawManifest = JSON.parse(manifestEntry.data.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) {
        throw new Error(`manifest.json 解析失败：${e.message}`);
      }
      const validated = validateManifest(rawManifest);
      if (!validated.ok) {
        throw new Error(validated.errors.join('；') || 'manifest.json 校验失败');
      }
      const manifest = validated.manifest;

      const id = String(manifest.id || '');
      const version = String(manifest.version || '');
      if (!TOOL_ID_RE.test(id)) throw new Error(`工具 ID 格式非法：${id}`);
      if (!TOOL_VERSION_RE.test(version)) throw new Error(`工具版本号格式非法：${version}`);
      if (manifest.minAppVersion && compareToolVersion(app.getVersion(), manifest.minAppVersion) < 0) {
        throw new Error(`请先更新应用（需要 v${manifest.minAppVersion} 及以上）`);
      }

      const verifiedFiles = verifyAndCollectFiles(manifest, extracted, requireHashes);
      const entry = (typeof manifest.entry === 'string' && isSafeToolRelPath(manifest.entry))
        ? manifest.entry
        : 'index.html';
      if (!verifiedFiles.some((f) => f.path === entry)) {
        throw new Error(`入口文件缺失：${entry}`);
      }

      return await withToolLock(id, async () => {
        const idDir = path.join(root, id);
        await mkdirWithRetry(idDir);
        const prev = await readInstalledMeta(id);
        if (!allowDowngrade && prev && compareToolVersion(version, prev.version) <= 0) {
          throw new Error(`不允许降级或重复安装（已安装 ${prev.version}，目标 ${version}）`);
        }

        const manager = getToolWindowManager();
        if (manager) manager.close(id);

        const targetDir = path.join(idDir, version);
        await rmWithRetry(targetDir, { recursive: true, force: true });
        await renameWithRetry(stagingDir, targetDir);

        const totalSize = verifiedFiles.reduce((n, f) => n + f.size, 0);
        const declaredPerms = parseStringList(manifest.permissions);
        let granted;
        if (Array.isArray(grantedPermissions)) {
          granted = parseStringList(grantedPermissions);
        } else if (prev) {
          const oldPerms = parseStringList(prev.grantedPermissions || prev.permissions);
          const declaredSet = new Set(declaredPerms);
          granted = oldPerms.filter((p) => declaredSet.has(p));
        } else {
          granted = declaredPerms;
        }

        const installed = {
          manifestVersion: manifest.manifestVersion || MANIFEST_VERSION,
          id,
          name: String(manifest.name || id),
          desc: String(manifest.description || manifest.summary || manifest.desc || ''),
          icon: String(manifest.icon || 'fas fa-puzzle-piece'),
          category: String(manifest.category || 'other'),
          author: manifest.author !== undefined ? manifest.author : (fallbackMeta && fallbackMeta.author !== undefined ? fallbackMeta.author : null),
          authorName: String(manifest.authorName || (fallbackMeta && fallbackMeta.authorName) || ''),
          version,
          entry,
          size: totalSize,
          source,
          installedAt: new Date().toISOString(),
          ...(prev ? { previousVersion: prev.version } : {}),
          permissions: declaredPerms,
          grantedPermissions: granted,
          ...(manifest.window ? { window: manifest.window } : {}),
          ...(manifest.network ? { network: manifest.network } : {}),
          ...(manifest.csp ? { csp: manifest.csp } : {}),
          ...(manifest.actions ? { actions: manifest.actions } : {}),
          protocolVersion: manifest.protocolVersion != null ? manifest.protocolVersion : PROTOCOL_VERSION,
          ...(manifest.minProtocolVersion ? { minProtocolVersion: manifest.minProtocolVersion } : {}),
          files: verifiedFiles.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }))
        };
        await writeFileAtomic(toolInstalledFile(id), JSON.stringify(installed, null, 2));

        try {
          const entries = await fsp.readdir(idDir, { withFileTypes: true });
          await Promise.all(
            entries
              .filter((e) => e.isDirectory() && e.name !== version)
              .map((e) => rmWithRetry(path.join(idDir, e.name), { recursive: true, force: true }).catch(() => {}))
          );
        } catch { /* ignore cleanup errors */ }

        return installed;
      });
    } catch (err) {
      await rmWithRetry(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async function installTool(sender, toolMeta) {
    const raw = (toolMeta && typeof toolMeta === 'object' && toolMeta.tool) ? toolMeta.tool : toolMeta;
    if (!raw || typeof raw !== 'object') return { success: false, error: '工具信息无效' };
    const id = String(raw.id || raw.toolId || '');
    if (!TOOL_ID_RE.test(id)) return { success: false, error: '工具 ID 无效' };
    if (raw.minAppVersion && compareToolVersion(app.getVersion(), raw.minAppVersion) < 0) {
      return { success: false, error: `请先更新应用（需要 v${raw.minAppVersion} 及以上）` };
    }
    const granted = Array.isArray(raw.grantedPermissions) ? parseStringList(raw.grantedPermissions) : null;
    const baseUrl = (typeof raw.downloadUrl === 'string' && /^https?:\/\//i.test(raw.downloadUrl))
      ? raw.downloadUrl
      : `${toolsStoreBase()}/api/tools/${encodeURIComponent(id)}/download`;
    const downloadUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;

    const sendProgress = (payload) => {
      try {
        if (sender && !sender.isDestroyed()) sender.send('tools-progress', payload);
      } catch { /* ignore */ }
    };

    try {
      sendProgress({ id, phase: 'download', index: 0, count: 1, path: `${id}.zip`, received: 0, total: Number(raw.size) || 0 });
      const res = await net.fetch(downloadUrl, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(TOOL_FILE_TIMEOUT)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentLen = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_ZIP_DOWNLOAD_BYTES) {
        return makeToolError(ERROR_CODES.quota_exceeded, `工具包下载大小超过 ${Math.round(MAX_ZIP_DOWNLOAD_BYTES / (1024 * 1024))}MB 上限`);
      }
      let zipBuf;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          received += chunk.length;
          if (received > MAX_ZIP_DOWNLOAD_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return makeToolError(ERROR_CODES.quota_exceeded, `工具包下载大小超过 ${Math.round(MAX_ZIP_DOWNLOAD_BYTES / (1024 * 1024))}MB 上限`);
          }
          chunks.push(chunk);
        }
        zipBuf = Buffer.concat(chunks, received);
      } else {
        zipBuf = Buffer.from(await res.arrayBuffer());
        if (zipBuf.length > MAX_ZIP_DOWNLOAD_BYTES) {
          return makeToolError(ERROR_CODES.quota_exceeded, `工具包下载大小超过 ${Math.round(MAX_ZIP_DOWNLOAD_BYTES / (1024 * 1024))}MB 上限`);
        }
      }
      sendProgress({ id, phase: 'download', index: 1, count: 1, path: `${id}.zip`, received: zipBuf.length, total: zipBuf.length });
      const installed = await installFromZipBytes(zipBuf, {
        source: 'store',
        requireHashes: true,
        allowDowngrade: false,
        grantedPermissions: granted,
        fallbackMeta: raw
      });
      return { success: true, installed };
    } catch (e) {
      return { success: false, error: (e && e.message) || '安装工具失败' };
    }
  }

  async function updateOneTool(sender, idOrOpts, grantedPermissions) {
    const id = (idOrOpts && typeof idOrOpts === 'object') ? String(idOrOpts.id || idOrOpts.toolId || '') : String(idOrOpts || '');
    const granted = (idOrOpts && typeof idOrOpts === 'object' && Array.isArray(idOrOpts.grantedPermissions))
      ? idOrOpts.grantedPermissions
      : (Array.isArray(grantedPermissions) ? grantedPermissions : null);
    if (!TOOL_ID_RE.test(id)) return { success: false, error: '工具 ID 无效' };
    const cur = await readInstalledMeta(id);
    if (!cur) return { success: false, error: '工具未安装' };
    const detail = await fetchToolDetail(id);
    const item = (detail && (detail.item || detail.tool)) || detail;
    const latestVer = item && item.version;
    if (!latestVer) return { success: false, error: (detail && detail.error) || '获取商店版本失败' };
    if (compareToolVersion(latestVer, cur.version) <= 0) {
      return { success: false, error: '当前已是最新版本（不允许降级）' };
    }
    const installArg = { ...item };
    if (granted) installArg.grantedPermissions = granted;
    return installTool(sender, installArg);
  }

  async function listInstalledTools() {
    const installed = {};
    let entries = [];
    try {
      entries = await fsp.readdir(toolsRoot(), { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !TOOL_ID_RE.test(entry.name)) continue;
      const meta = await readInstalledMeta(entry.name);
      if (!meta) continue;
      const item = {
        version: String(meta.version),
        installedAt: String(meta.installedAt || ''),
        size: Number(meta.size) || 0
      };
      for (const k of [
        'name', 'desc', 'icon', 'category', 'author', 'authorName',
        'entry', 'source', 'previousVersion', 'permissions', 'grantedPermissions',
        'window', 'network', 'csp', 'actions'
      ]) {
        if (meta[k] !== undefined) item[k] = meta[k];
      }
      installed[entry.name] = item;
    }
    return { success: true, installed };
  }

  async function updateAllTools(sender, opts = {}) {
    const catalog = await fetchToolsManifest({});
    if (!catalog || !catalog.success) return catalog || { success: false, error: '获取目录失败' };
    const items = Array.isArray(catalog.items) ? catalog.items : (Array.isArray(catalog.tools) ? catalog.tools : []);
    const byId = new Map(items.filter((x) => x && x.id).map((x) => [String(x.id), x]));
    const { installed } = await listInstalledTools();
    const autoGrant = !!(opts && opts.autoGrant);
    const results = [];

    for (const [id, info] of Object.entries(installed || {})) {
      if ((info.source || 'store') !== 'store') continue;
      const remote = byId.get(id);
      if (!remote || !remote.version) continue;
      if (compareToolVersion(remote.version, info.version) <= 0) continue;
      const curPerms = new Set(parseStringList(info.grantedPermissions || info.permissions));
      const newPerms = parseStringList(remote.permissions).filter((p) => !curPerms.has(p));
      if (newPerms.length > 0 && !autoGrant) {
        results.push({
          id,
          success: false,
          needsPermissionConfirm: true,
          newPermissions: newPerms,
          version: remote.version
        });
        continue;
      }
      const res = await installTool(sender, remote);
      results.push({
        id,
        success: !!(res && res.success),
        version: remote.version,
        error: res && res.error
      });
    }
    return { success: true, results };
  }

  async function importLocalTool(zipPathOrOpts) {
    const settings = getSettings ? getSettings() : {};
    const devMode = !!(settings && (settings.toolsDevMode || settings.developerMode));
    if (!devMode) {
      return { success: false, error: '请先在设置中开启「开发者模式」后再导入本地工具包' };
    }
    let zipPath = '';
    let granted = null;
    if (typeof zipPathOrOpts === 'string') {
      zipPath = zipPathOrOpts.trim();
    } else if (zipPathOrOpts && typeof zipPathOrOpts === 'object') {
      zipPath = String(zipPathOrOpts.zipPath || zipPathOrOpts.path || '').trim();
      if (Array.isArray(zipPathOrOpts.grantedPermissions)) granted = zipPathOrOpts.grantedPermissions;
    }
    if (!zipPath) {
      const mainWin = getMainWindow ? getMainWindow() : undefined;
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWin, {
        title: '选择本地工具包（.zip）',
        properties: ['openFile'],
        filters: [{ name: '工具包 (.zip)', extensions: ['zip'] }]
      });
      if (canceled || !filePaths || !filePaths.length) {
        return { success: true, canceled: true };
      }
      zipPath = filePaths[0];
    }
    try {
      const zipBuf = await fsp.readFile(zipPath);
      const installed = await installFromZipBytes(zipBuf, {
        source: 'local',
        requireHashes: false,
        allowDowngrade: true,
        grantedPermissions: granted
      });
      return { success: true, installed };
    } catch (e) {
      return { success: false, error: (e && e.message) || '导入本地工具包失败' };
    }
  }

  async function removeTool(idOrOpts, deleteDataArg) {
    const toolId = (idOrOpts && typeof idOrOpts === 'object')
      ? String(idOrOpts.id || idOrOpts.toolId || '')
      : String(idOrOpts || '');
    const deleteData = (idOrOpts && typeof idOrOpts === 'object')
      ? !!idOrOpts.deleteData
      : !!deleteDataArg;
    if (!TOOL_ID_RE.test(toolId)) return { success: false, error: '工具 ID 无效' };
    return withToolLock(toolId, async () => {
      try {
        const manager = getToolWindowManager();
        if (manager) manager.close(toolId);
        await rmWithRetry(path.join(toolsRoot(), toolId), { recursive: true, force: true });
        if (deleteData) {
          clearToolKvCache(toolId);
          await rmWithRetry(toolDataFile(toolId), { force: true }).catch(() => {});
        }
        return { success: true };
      } catch (e) {
        return { success: false, error: e.message || '卸载工具失败' };
      }
    });
  }

  async function getToolEntryUrl(id, entry) {
    if (!TOOL_ID_RE.test(String(id))) return { success: false, error: '工具 ID 无效' };
    const installed = await readInstalledMeta(String(id));
    if (!installed) return { success: false, error: '工具未安装' };
    const entryPath = pickToolEntry(installed, entry);
    if (!entryPath) return { success: false, error: '工具入口文件缺失' };
    const encoded = entryPath.split('/').map(encodeURIComponent).join('/');
    return { success: true, url: `tool://${String(id)}/${encoded}` };
  }

  return {
    readInstalledMeta,
    readInstalledMetaSync,
    getToolManifestSync,
    hasToolPermissionSync,
    hasToolPermission,
    pickToolEntry,
    getOjAuthHeaders,
    fetchStoreJson,
    fetchToolsManifest,
    fetchToolDetail,
    verifyAndCollectFiles,
    installFromZipBytes,
    installTool,
    updateOneTool,
    listInstalledTools,
    updateAllTools,
    importLocalTool,
    removeTool,
    getToolEntryUrl
  };
}

module.exports = {
  createToolStore
};
