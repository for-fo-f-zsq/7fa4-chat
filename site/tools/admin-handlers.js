'use strict';

/**
 * 工具商店管理员审核接口处理器与统计汇总。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sendJson, readJson } = require('../lib/http');
const { safeJoin } = require('../lib/path-guard');
const { toPublicSummary } = require('./package');

function createAdminHandlers({
  dataDir,
  packagesDir,
  maxLogs = 1000,
  maxJsonBytes = 1024 * 1024,
  catalogStore,
  submissionsStore,
  logsStore,
  appendLog,
  auditAdmin
}) {
  async function handleAdminQueue(req, res) {
    const subs = await submissionsStore.read();
    const catalog = await catalogStore.read();
    sendJson(res, 200, {
      ok: true,
      pending: subs.filter((s) => s.status === 'pending'),
      rejected: subs.filter((s) => s.status === 'rejected'),
      published: catalog.filter((t) => (t.status || 'published') === 'published'),
      takenDown: catalog.filter((t) => t.status === 'taken_down')
    });
  }

  async function handleAdminApprove(req, res, id) {
    let body = {};
    try {
      body = await readJson(req, maxJsonBytes);
    } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
      return;
    }

    const subs = await submissionsStore.read();
    const targetAuthor = body.author !== undefined ? Number(body.author) : null;
    const sub = subs.find(
      (s) => s.id === id && s.status === 'pending' && (targetAuthor === null || Number(s.author) === targetAuthor)
    );
    if (!sub) {
      sendJson(res, 404, { ok: false, error: 'submission_not_found', message: '未找到对应的待审提交' });
      return;
    }

    const catalog = await catalogStore.read();
    const existing = catalog.find((t) => t.id === id);
    if (existing && Number(existing.author) !== Number(sub.author)) {
      sendJson(res, 409, {
        ok: false,
        error: 'id_conflict',
        message: `该 ID 已由其他作者 (UID ${existing.author}) 上架`
      });
      return;
    }

    const srcZip = safeJoin(dataDir, sub.packageFile);
    const relPkg = path.posix.join('packages', sub.id, `${sub.version}.zip`);
    const destZip = safeJoin(dataDir, relPkg);
    if (!srcZip || !destZip || !fs.existsSync(srcZip)) {
      sendJson(res, 404, { ok: false, error: 'package_missing', message: '待审工具包文件缺失' });
      return;
    }
    await fsp.mkdir(path.dirname(destZip), { recursive: true });
    await fsp.copyFile(srcZip, destZip);
    await fsp.unlink(srcZip).catch(() => {});

    const now = new Date().toISOString();
    const publishedRecord = {
      ...sub,
      downloads: existing ? Number(existing.downloads || 0) : 0,
      createdAt: existing?.createdAt || sub.submittedAt || now,
      updatedAt: now,
      approvedAt: now,
      status: 'published',
      packageFile: relPkg
    };
    delete publishedRecord.rejectReason;
    delete publishedRecord.reviewedAt;

    await catalogStore.update((items) => [publishedRecord, ...items.filter((it) => it.id !== id)]);
    await submissionsStore.update((items) =>
      items.filter((s) => !(s.id === id && Number(s.author) === Number(sub.author) && s.status === 'pending'))
    );

    await appendLog({
      action: 'approve',
      toolId: id,
      version: sub.version,
      author: sub.author,
      actor: 'admin',
      details: '审核通过并上架'
    });
    await auditAdmin(req, 'tools.approve', id, { version: sub.version, author: sub.author });

    sendJson(res, 200, { ok: true, tool: toPublicSummary(publishedRecord) });
  }

  async function handleAdminReject(req, res, id) {
    let body = {};
    try {
      body = await readJson(req, maxJsonBytes);
    } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
      return;
    }
    const reason = String(body.reason || '').trim();
    if (!reason) {
      sendJson(res, 400, { ok: false, error: 'reason_required', message: '驳回必须填写原因' });
      return;
    }
    const targetAuthor = body.author !== undefined ? Number(body.author) : null;
    let updated = null;
    await submissionsStore.update((items) =>
      items.map((s) => {
        if (!updated && s.id === id && s.status === 'pending' && (targetAuthor === null || Number(s.author) === targetAuthor)) {
          updated = { ...s, status: 'rejected', rejectReason: reason, reviewedAt: new Date().toISOString() };
          return updated;
        }
        return s;
      })
    );
    if (!updated) {
      sendJson(res, 404, { ok: false, error: 'submission_not_found', message: '未找到对应的待审提交' });
      return;
    }
    await appendLog({
      action: 'reject',
      toolId: id,
      version: updated.version,
      author: updated.author,
      actor: 'admin',
      reason
    });
    await auditAdmin(req, 'tools.reject', id, { version: updated.version, author: updated.author, reason });
    sendJson(res, 200, { ok: true, submission: updated });
  }

  async function handleAdminTakedown(req, res, id) {
    let body = {};
    try {
      body = await readJson(req, maxJsonBytes);
    } catch {
      /* optional */
    }
    const reason = String(body.reason || '').trim();
    let updated = null;
    await catalogStore.update((items) =>
      items.map((t) => {
        if (t.id === id) {
          updated = { ...t, status: 'taken_down', takedownReason: reason || null, updatedAt: new Date().toISOString() };
          return updated;
        }
        return t;
      })
    );
    if (!updated) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
      return;
    }
    await appendLog({
      action: 'takedown',
      toolId: id,
      version: updated.version,
      author: updated.author,
      actor: 'admin',
      reason: reason || undefined
    });
    await auditAdmin(req, 'tools.takedown', id, { version: updated.version, reason: reason || null });
    sendJson(res, 200, { ok: true, tool: updated });
  }

  async function handleAdminRestore(req, res, id) {
    let updated = null;
    await catalogStore.update((items) =>
      items.map((t) => {
        if (t.id === id) {
          updated = { ...t, status: 'published', takedownReason: null, updatedAt: new Date().toISOString() };
          return updated;
        }
        return t;
      })
    );
    if (!updated) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
      return;
    }
    await appendLog({
      action: 'restore',
      toolId: id,
      version: updated.version,
      author: updated.author,
      actor: 'admin'
    });
    await auditAdmin(req, 'tools.restore', id, { version: updated.version });
    sendJson(res, 200, { ok: true, tool: updated });
  }

  async function handleAdminDelete(req, res, id, url) {
    const scope = url.searchParams.get('scope') || 'all';
    const authorParam = url.searchParams.get('author');
    const targetAuthor = authorParam !== null ? Number(authorParam) : null;

    let removedCatalog = 0;
    let removedSubs = 0;

    const removeFromStore = async (store, onMatch) => {
      await store.update((items) => {
        const next = [];
        for (const item of items) {
          if (item.id === id && (targetAuthor === null || Number(item.author) === targetAuthor)) {
            onMatch();
            if (item.packageFile) {
              const p = safeJoin(dataDir, item.packageFile);
              if (p) fsp.unlink(p).catch(() => {});
            }
            continue;
          }
          next.push(item);
        }
        return next;
      });
    };

    if (scope === 'all' || scope === 'catalog') {
      await removeFromStore(catalogStore, () => {
        removedCatalog++;
      });
      if (targetAuthor === null) {
        const pkgDir = safeJoin(packagesDir, id);
        if (pkgDir) await fsp.rm(pkgDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (scope === 'all' || scope === 'submission') {
      await removeFromStore(submissionsStore, () => {
        removedSubs++;
      });
    }

    if (removedCatalog === 0 && removedSubs === 0) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到要删除的工具或提交' });
      return;
    }

    await appendLog({
      action: 'delete',
      toolId: id,
      author: targetAuthor ?? undefined,
      actor: 'admin',
      details: `删除目录 ${removedCatalog} 条、提交 ${removedSubs} 条`
    });
    await auditAdmin(req, 'tools.delete', id, {
      removedCatalog,
      removedSubs,
      author: targetAuthor
    });

    sendJson(res, 200, { ok: true, removedCatalog, removedSubs });
  }

  async function handleAdminLogs(req, res, url) {
    const limit = Math.min(maxLogs, Math.max(1, Number(url.searchParams.get('limit') || 100)));
    const items = await logsStore.read();
    sendJson(res, 200, { ok: true, items: items.slice(0, limit) });
  }

  /** 后台概览用的工具商店统计（纯读，不修改数据）。 */
  async function getAdminStats() {
    const [catalog, subs] = await Promise.all([catalogStore.read(), submissionsStore.read()]);
    return {
      pendingReview: subs.filter((s) => s.status === 'pending').length,
      published: catalog.filter((t) => t.status === 'published').length,
      takenDown: catalog.filter((t) => t.status === 'taken_down').length,
      rejected: subs.filter((s) => s.status === 'rejected').length,
      totalTools: catalog.length,
      totalSubmissions: subs.length,
      totalDownloads: catalog.reduce((n, t) => n + Number(t.downloads || 0), 0)
    };
  }

  return {
    handleAdminQueue,
    handleAdminApprove,
    handleAdminReject,
    handleAdminTakedown,
    handleAdminRestore,
    handleAdminDelete,
    handleAdminLogs,
    getAdminStats
  };
}

module.exports = { createAdminHandlers };
