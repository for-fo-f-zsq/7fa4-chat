'use strict';

/**
 * 工具商店公开接口与开发者提交/查询处理器。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sendJson } = require('../lib/http');
const { safeJoin } = require('../lib/path-guard');
const { compareSemver } = require('../lib/semver');
const { parseZip } = require('../lib/zip');
const { ICON_MIME, extractZipFromRequest, parseToolPackage, toPublicSummary } = require('./package');

function createPublicHandlers({ dataDir, catalogStore, submissionsStore, appendLog, resolveDeveloper }) {
  async function handleCatalog(req, res, url) {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const category = (url.searchParams.get('category') || '').trim().toLowerCase();
    const sort = (url.searchParams.get('sort') || 'recommended').trim().toLowerCase();

    const all = await catalogStore.read();
    let list = all.filter((t) => (t.status || 'published') === 'published').map(toPublicSummary);

    if (category && category !== 'all') {
      list = list.filter((t) => String(t.category || '').toLowerCase() === category);
    }
    if (q) {
      list = list.filter((t) => {
        const hay = [t.id, t.name, t.summary, t.description, t.authorName, t.category].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }

    list.sort((a, b) => {
      if (sort === 'downloads') {
        return b.downloads - a.downloads || String(b.updatedAt).localeCompare(String(a.updatedAt));
      }
      if (sort === 'updated') {
        return String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.downloads - a.downloads;
      }
      // recommended: 官方与下载量综合排序
      const scoreA = (a.isOfficial ? 1000 : 0) + a.downloads;
      const scoreB = (b.isOfficial ? 1000 : 0) + b.downloads;
      return scoreB - scoreA || String(b.updatedAt).localeCompare(String(a.updatedAt));
    });

    sendJson(res, 200, { ok: true, total: list.length, items: list });
  }

  async function handleDetail(req, res, id) {
    const all = await catalogStore.read();
    const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
    if (!found) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
      return;
    }
    const detail = {
      ...toPublicSummary(found),
      readme: found.readme || '',
      window: found.window || null,
      actions: Array.isArray(found.actions) ? found.actions : []
    };
    sendJson(res, 200, { ok: true, tool: detail });
  }

  async function handleDownload(req, res, id) {
    const all = await catalogStore.read();
    const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
    if (!found || !found.packageFile) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到可下载的工具包' });
      return;
    }
    const pkgPath = safeJoin(dataDir, found.packageFile);
    if (!pkgPath) {
      sendJson(res, 400, { ok: false, error: 'invalid_path' });
      return;
    }
    let st;
    try {
      st = await fsp.stat(pkgPath);
      if (!st.isFile()) throw new Error('not_file');
    } catch {
      sendJson(res, 404, { ok: false, error: 'package_missing', message: '工具包文件不存在' });
      return;
    }

    if (req.method === 'GET') {
      await catalogStore.update((items) =>
        items.map((item) => (item.id === id ? { ...item, downloads: Number(item.downloads || 0) + 1 } : item))
      );
    }

    const headers = {
      'Content-Type': 'application/zip',
      'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="${found.id}-${found.version}.zip"`,
      'Cache-Control': 'no-cache'
    };
    if (found.sha256) headers['X-Tool-Sha256'] = found.sha256;

    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    const stream = fs.createReadStream(pkgPath);
    stream.on('open', () => {
      if (!res.headersSent) res.writeHead(200, headers);
      stream.pipe(res);
    });
    stream.on('error', () => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'read_failed' });
      else if (!res.destroyed) res.destroy();
    });
  }

  async function handleIcon(req, res, id) {
    const all = await catalogStore.read();
    const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
    if (!found || !found.packageFile || !found.iconEntryPath) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    const pkgPath = safeJoin(dataDir, found.packageFile);
    if (!pkgPath) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    try {
      const zipBuf = await fsp.readFile(pkgPath);
      const entries = parseZip(zipBuf);
      const iconBuf = entries.get(found.iconEntryPath);
      if (!iconBuf) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      const ext = path.extname(found.iconEntryPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': ICON_MIME[ext] || 'application/octet-stream',
        'Content-Length': iconBuf.length,
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(iconBuf);
    } catch {
      sendJson(res, 404, { ok: false, error: 'not_found' });
    }
  }

  async function handleSubmit(req, res) {
    const dev = await resolveDeveloper(req);
    if (!dev) {
      sendJson(res, 401, { ok: false, error: 'unauthorized', message: '请先登录 OJ 账号或提供开发者凭证' });
      return;
    }

    let parsed;
    try {
      const zipBuf = await extractZipFromRequest(req);
      parsed = parseToolPackage(zipBuf, dev);
    } catch (e) {
      sendJson(res, e.code || 400, {
        ok: false,
        error: e.errorCode || 'invalid_package',
        message: e.message || '工具包解析失败'
      });
      return;
    }

    const { meta, zipBuf: finalZipBuf } = parsed;
    const now = new Date().toISOString();
    const catalog = await catalogStore.read();
    const existing = catalog.find((t) => t.id === meta.id);

    if (existing) {
      if (Number(existing.author) !== dev.uid) {
        sendJson(res, 409, {
          ok: false,
          error: 'id_conflict',
          message: `工具 ID "${meta.id}" 已被其他作者 (UID ${existing.author}) 占用，请更换 ID 后重新提交`
        });
        return;
      }
      if (compareSemver(meta.version, existing.version) <= 0) {
        sendJson(res, 400, {
          ok: false,
          error: 'version_not_increased',
          message: `新版本号 (${meta.version}) 必须高于当前线上版本 (${existing.version})，不允许降级或重复发版`
        });
        return;
      }

      // 同作者更新：直接发布新版本
      const relPkg = path.posix.join('packages', meta.id, `${meta.version}.zip`);
      const absPkg = safeJoin(dataDir, relPkg);
      await fsp.mkdir(path.dirname(absPkg), { recursive: true });
      await fsp.writeFile(absPkg, finalZipBuf);

      const updatedRecord = {
        ...existing,
        ...meta,
        downloads: Number(existing.downloads || 0),
        createdAt: existing.createdAt || existing.updatedAt || now,
        updatedAt: now,
        status: existing.status === 'taken_down' ? 'taken_down' : 'published',
        packageFile: relPkg
      };

      await catalogStore.update((items) => items.map((it) => (it.id === meta.id ? updatedRecord : it)));
      await submissionsStore.update((items) =>
        items.filter((s) => !(s.id === meta.id && Number(s.author) === dev.uid && s.status === 'pending'))
      );
      await appendLog({
        action: 'auto_update',
        toolId: meta.id,
        version: meta.version,
        author: dev.uid,
        actor: `uid:${dev.uid}`,
        details: `作者直接发布更新 ${existing.version} -> ${meta.version}`
      });

      sendJson(res, 200, {
        ok: true,
        status: updatedRecord.status,
        directUpdate: true,
        tool: toPublicSummary(updatedRecord)
      });
      return;
    }

    // 新 ID：进入待审队列（同一作者重复提交会顶掉旧待审）
    const relSub = path.posix.join('submissions', `${meta.id}-u${dev.uid}-${meta.version}.zip`);
    const absSub = safeJoin(dataDir, relSub);
    await fsp.mkdir(path.dirname(absSub), { recursive: true });
    await fsp.writeFile(absSub, finalZipBuf);

    const subRecord = {
      ...meta,
      status: 'pending',
      rejectReason: null,
      submittedAt: now,
      updatedAt: now,
      reviewedAt: null,
      packageFile: relSub
    };

    let replacedOld = false;
    await submissionsStore.update((items) => {
      const next = [];
      for (const s of items) {
        if (s.id === meta.id && Number(s.author) === dev.uid && s.status === 'pending') {
          replacedOld = true;
          if (s.packageFile && s.packageFile !== relSub) {
            const oldAbs = safeJoin(dataDir, s.packageFile);
            if (oldAbs) fsp.unlink(oldAbs).catch(() => {});
          }
          continue;
        }
        next.push(s);
      }
      next.unshift(subRecord);
      return next;
    });

    await appendLog({
      action: replacedOld ? 'resubmit_pending' : 'submit_pending',
      toolId: meta.id,
      version: meta.version,
      author: dev.uid,
      actor: `uid:${dev.uid}`,
      details: replacedOld ? '替换原待审提交' : '首次提交进入审核队列'
    });

    sendJson(res, 201, {
      ok: true,
      status: 'pending',
      replaced: replacedOld,
      submission: subRecord
    });
  }

  async function handleMySubmissions(req, res) {
    const dev = await resolveDeveloper(req);
    if (!dev) {
      sendJson(res, 401, { ok: false, error: 'unauthorized', message: '请先登录 OJ 账号或提供开发者凭证' });
      return;
    }
    const subs = (await submissionsStore.read()).filter((s) => Number(s.author) === dev.uid);
    const catalog = (await catalogStore.read()).filter((t) => Number(t.author) === dev.uid);

    const pending = subs.filter((s) => s.status === 'pending');
    const rejected = subs.filter((s) => s.status === 'rejected');
    const published = catalog.filter((t) => (t.status || 'published') === 'published').map(toPublicSummary);
    const takenDown = catalog.filter((t) => t.status === 'taken_down').map(toPublicSummary);

    sendJson(res, 200, {
      ok: true,
      author: dev.uid,
      authorName: dev.name,
      pending,
      published,
      rejected,
      takenDown,
      items: [
        ...pending,
        ...published.map((t) => ({ ...t, status: 'published' })),
        ...takenDown.map((t) => ({ ...t, status: 'taken_down' })),
        ...rejected
      ]
    });
  }

  return {
    handleCatalog,
    handleDetail,
    handleDownload,
    handleIcon,
    handleSubmit,
    handleMySubmissions
  };
}

module.exports = { createPublicHandlers };
