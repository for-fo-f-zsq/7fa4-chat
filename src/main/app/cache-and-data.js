'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

// ========== 用户姓名数据库（users.7c，AES-256-GCM 加密） ==========
const USERS_DB_PASSPHRASE = '7fa4-chat::users-db::v1';
const USERS_DB_CACHE_TTL_MS = 30 * 1000;
const WEB_CACHE_FILES = [
  'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'Local Storage', 'IndexedDB', 'Session Storage', 'Shared Dictionary',
];
const UPDATE_LOG_FILES = ['pending-updates', 'logs'];

async function calcPathSize(targetPath) {
  try {
    const st = await fs.stat(targetPath);
    if (!st.isDirectory()) return st.size;
    let sum = 0;
    for (const entry of await fs.readdir(targetPath, { withFileTypes: true })) {
      sum += await calcPathSize(path.join(targetPath, entry.name));
    }
    return sum;
  } catch {
    return 0;
  }
}

async function removeUnlockedContents(dirPath) {
  try {
    for (const entry of await fs.readdir(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await removeUnlockedContents(full);
        await fs.rmdir(full).catch(() => {});
      } else {
        await fs.unlink(full).catch(() => {});
      }
    }
  } catch {}
}

function registerCacheAndData({
  app,
  dialog,
  session,
  handleMainIpc,
  getMainWindow,
  getUserStore,
  getEngineInstance,
  getToolWindowManager,
  getServerId,
  OFFICIAL_SERVER_ID,
  resolveDbFilename,
  usersDbPath,
}) {
  const pendingToolDraftClear = new Set();
  let usersDbPromise = null;
  let usersDbReleaseTimer = null;

  function clearUsersDbCache() {
    if (usersDbReleaseTimer) {
      clearTimeout(usersDbReleaseTimer);
      usersDbReleaseTimer = null;
    }
    usersDbPromise = null;
  }

  async function clearUserChatData(userDataDir, numUid) {
    await fs.rm(path.join(userDataDir, 'data', `${numUid}.7c`), { force: true });
    const userStore = getUserStore();
    if (userStore) {
      userStore.cleanAllMessages(numUid);
      try {
        if (userStore.db) {
          userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine-baselines:${numUid}`);
          userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine:baselines:${numUid}`);
          userStore.db.pragma('wal_checkpoint(TRUNCATE)');
          userStore.db.exec('VACUUM');
        } else if (typeof userStore.setKV === 'function') {
          userStore.setKV(`engine-baselines:${numUid}`, '');
        }
      } catch {}
    }
    const engineInstance = getEngineInstance();
    if (engineInstance && engineInstance._internals && engineInstance._internals.state) {
      const st = engineInstance._internals.state;
      if (st.lastSendTimes) st.lastSendTimes.clear();
      if (st.sameSecond) st.sameSecond.clear();
      if (st.backfill) st.backfill.clear();
    }
  }

  handleMainIpc('export-data', async (event, data) => {
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(getMainWindow(), {
        title: '导出聊天数据',
        defaultPath: `7fa4-chat-backup-${Date.now()}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePath) return { success: false, canceled: true };
      await fs.writeFile(filePath, data, 'utf8');
      return { success: true, path: filePath };
    } catch (e) { return { success: false, error: e.message }; }
  });

  handleMainIpc('import-data', async () => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(getMainWindow(), {
        title: '导入聊天数据',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePaths.length) return { success: false, canceled: true };
      const content = await fs.readFile(filePaths[0], 'utf8');
      return { success: true, data: content };
    } catch (e) { return { success: false, error: e.message }; }
  });

  handleMainIpc('get-cache-size', async () => {
    try {
      const userDataDir = app.getPath('userData');
      const sid = getServerId() || OFFICIAL_SERVER_ID;
      const dbFile = resolveDbFilename(sid);
      const isOfficial = sid === OFFICIAL_SERVER_ID;
      const chatFiles = isOfficial
        ? ['data', dbFile, `${dbFile}-wal`, `${dbFile}-shm`]
        : [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
      const chatFileSet = new Set(chatFiles);
      const webCacheSet = new Set(WEB_CACHE_FILES);
      const updateLogSet = new Set(UPDATE_LOG_FILES);

      let chatSize = 0;
      for (const f of chatFiles) chatSize += await calcPathSize(path.join(userDataDir, f));
      const filesCacheSize = await calcPathSize(path.join(userDataDir, 'files-cache', sid));

      let toolsPkgSize = 0;
      let otherBackendsSize = 0;
      if (isOfficial) {
        try {
          for (const entry of await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true })) {
            const sz = await calcPathSize(path.join(userDataDir, 'tools', entry.name));
            if (entry.isDirectory() && entry.name.includes('.')) otherBackendsSize += sz;
            else toolsPkgSize += sz;
          }
        } catch {}
      } else {
        toolsPkgSize = await calcPathSize(path.join(userDataDir, 'tools', sid));
        try {
          for (const entry of await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true })) {
            if (entry.name !== sid) otherBackendsSize += await calcPathSize(path.join(userDataDir, 'tools', entry.name));
          }
        } catch {}
      }

      let toolsDataSize = 0;
      if (isOfficial) {
        try {
          for (const entry of await fs.readdir(path.join(userDataDir, 'tools-data'), { withFileTypes: true })) {
            const sz = await calcPathSize(path.join(userDataDir, 'tools-data', entry.name));
            if (entry.isDirectory()) otherBackendsSize += sz;
            else toolsDataSize += sz;
          }
        } catch {}
      } else {
        toolsDataSize += await calcPathSize(path.join(userDataDir, 'tools-data', sid));
        try {
          for (const entry of await fs.readdir(path.join(userDataDir, 'tools-data'), { withFileTypes: true })) {
            if (entry.name !== sid) otherBackendsSize += await calcPathSize(path.join(userDataDir, 'tools-data', entry.name));
          }
        } catch {}
      }

      try {
        for (const entry of await fs.readdir(path.join(userDataDir, 'files-cache'), { withFileTypes: true })) {
          if (entry.name !== sid) otherBackendsSize += await calcPathSize(path.join(userDataDir, 'files-cache', entry.name));
        }
      } catch {}

      let updatesSize = 0;
      for (const f of UPDATE_LOG_FILES) updatesSize += await calcPathSize(path.join(userDataDir, f));

      let webCacheSize = 0;
      for (const f of WEB_CACHE_FILES) webCacheSize += await calcPathSize(path.join(userDataDir, f));
      const currentCatalogName = isOfficial ? 'tools-catalog-cache.json' : `tools-catalog-cache-${sid}.json`;
      webCacheSize += await calcPathSize(path.join(userDataDir, currentCatalogName));

      let otherSize = 0;
      const handledTop = new Set(['tools', 'tools-data', 'files-cache', currentCatalogName, ...chatFileSet, ...updateLogSet, ...webCacheSet]);
      try {
        for (const entry of await fs.readdir(userDataDir, { withFileTypes: true })) {
          if (handledTop.has(entry.name)) continue;
          const sz = await calcPathSize(path.join(userDataDir, entry.name));
          if (
            entry.name === 'data'
            || /^data(-.*)?\.db(-wal|-shm)?$/i.test(entry.name)
            || /^tools-catalog-cache.*\.json$/i.test(entry.name)
          ) {
            otherBackendsSize += sz;
          } else {
            otherSize += sz;
          }
        }
      } catch {}

      const totalSize = chatSize + toolsPkgSize + toolsDataSize + filesCacheSize + updatesSize + webCacheSize + otherBackendsSize + otherSize;
      const categories = [
        { key: 'chat', label: '聊天记录与数据库', size: chatSize, color: '#4f7cf7', clearable: true },
        { key: 'files-cache', label: '附件与图片缓存', size: filesCacheSize, color: '#06b6d4', clearable: true },
        { key: 'tools-pkg', label: '已安装工具包', size: toolsPkgSize, color: '#22c55e', clearable: false },
        { key: 'tools-data', label: '工具草稿缓存与插件数据', size: toolsDataSize, color: '#14b8a6', clearable: true },
        { key: 'webcache', label: '界面与网页缓存', size: webCacheSize, color: '#8b5cf6', clearable: true },
        { key: 'updates', label: '更新包与日志', size: updatesSize, color: '#f59e0b', clearable: true },
        { key: 'other-backends', label: '其他后端数据', size: otherBackendsSize, color: '#64748b', clearable: false },
        { key: 'other', label: '配置与状态文件', size: otherSize, color: '#94a3b8', clearable: false },
      ];
      return { success: true, serverId: sid, size: chatSize, totalSize, categories };
    } catch (e) { return { success: false, error: e.message }; }
  });

  handleMainIpc('clear-cache-categories', async (event, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      const cats = Array.isArray(p.categories) ? p.categories.map((c) => String(c)) : [];
      if (cats.length === 0) return { success: false, error: '未选择任何清理项' };
      const userDataDir = app.getPath('userData');
      const cleared = [];
      const sid = getServerId() || OFFICIAL_SERVER_ID;

      if (cats.includes('chat')) {
        const numUid = p.uid != null && p.uid !== '' ? Number(p.uid) : NaN;
        if (!Number.isFinite(numUid) || numUid <= 0) return { success: false, error: '清理聊天记录需要先登录账号' };
        await clearUserChatData(userDataDir, numUid);
        cleared.push('chat');
      }

      if (cats.includes('files-cache')) {
        const fcDir = path.join(userDataDir, 'files-cache', sid);
        await removeUnlockedContents(fcDir);
        await fs.rm(fcDir, { recursive: true, force: true }).catch(() => {});
        cleared.push('files-cache');
      }

      if (cats.includes('tools-data') || cats.includes('tools')) {
        const toolWindowManager = getToolWindowManager();
        try {
          if (toolWindowManager && typeof toolWindowManager.closeAll === 'function') toolWindowManager.closeAll();
        } catch {}
        const clearedToolIds = new Set(['calculator', 'image', 'markdown', 'graph_editor', 'math', 'timer']);
        if (sid === OFFICIAL_SERVER_ID) {
          const tdRoot = path.join(userDataDir, 'tools-data');
          try {
            for (const entry of await fs.readdir(tdRoot, { withFileTypes: true })) {
              if (!entry.isDirectory()) {
                if (entry.name.endsWith('.json')) clearedToolIds.add(entry.name.slice(0, -5));
                await fs.rm(path.join(tdRoot, entry.name), { force: true }).catch((e) => console.error('[cache] 删除失败:', entry.name, e.message));
              }
            }
          } catch {}
          try {
            for (const entry of await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true })) {
              if (entry.isDirectory() && !entry.name.includes('.')) clearedToolIds.add(entry.name);
            }
          } catch {}
        } else {
          const tdDir = path.join(userDataDir, 'tools-data', sid);
          try {
            for (const entry of await fs.readdir(tdDir, { withFileTypes: true })) {
              if (!entry.isDirectory() && entry.name.endsWith('.json')) clearedToolIds.add(entry.name.slice(0, -5));
            }
          } catch {}
          try {
            for (const entry of await fs.readdir(path.join(userDataDir, 'tools', sid), { withFileTypes: true })) {
              if (entry.isDirectory()) clearedToolIds.add(entry.name);
            }
          } catch {}
          await removeUnlockedContents(tdDir);
          await fs.rm(tdDir, { recursive: true, force: true }).catch((e) => console.error('[cache] 删除失败:', tdDir, e.message));
        }
        for (const id of clearedToolIds) {
          if (id && /^[a-z0-9][a-z0-9_-]*$/i.test(id)) pendingToolDraftClear.add(id);
        }
        if (session.defaultSession && typeof session.defaultSession.clearStorageData === 'function') {
          for (const id of clearedToolIds) {
            if (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) continue;
            await session.defaultSession.clearStorageData({
              origin: `tool://${id}`,
              storages: ['localstorage', 'indexdb', 'cachestorage'],
            }).catch(() => {});
          }
        }
        cleared.push('tools-data');
      }

      if (cats.includes('webcache')) {
        if (session.defaultSession) {
          await session.defaultSession.clearCache().catch(() => {});
          if (typeof session.defaultSession.clearCodeCaches === 'function') {
            await session.defaultSession.clearCodeCaches({}).catch(() => {});
          }
          if (typeof session.defaultSession.clearStorageData === 'function') {
            await session.defaultSession.clearStorageData({
              storages: ['cachestorage', 'shadercache', 'serviceworkers', 'websql'],
            }).catch(() => {});
          }
        }
        for (const dirName of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']) {
          await removeUnlockedContents(path.join(userDataDir, dirName));
        }
        cleared.push('webcache');
      }

      if (cats.includes('updates')) {
        for (const dirName of UPDATE_LOG_FILES) {
          const dir = path.join(userDataDir, dirName);
          await removeUnlockedContents(dir);
          await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
        cleared.push('updates');
      }

      return { success: true, cleared };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  handleMainIpc('clear-cache', async (event, uid) => {
    try {
      const numUid = uid != null && uid !== '' ? Number(uid) : NaN;
      if (!Number.isFinite(numUid) || numUid <= 0) return { success: false, error: '未登录，无法清理缓存' };
      await clearUserChatData(app.getPath('userData'), numUid);
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  });

  handleMainIpc('load-users-db', async () => {
    if (getServerId() !== OFFICIAL_SERVER_ID) return { success: true, data: {} };
    if (usersDbPromise) return usersDbPromise;
    const promise = (async () => {
      try {
        const payload = JSON.parse(await fs.readFile(usersDbPath, 'utf8'));
        const key = crypto.createHash('sha256').update(USERS_DB_PASSPHRASE).digest();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
        const dec = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
        return { success: true, data: JSON.parse(dec.toString('utf8')) };
      } catch (e) {
        if (usersDbPromise === promise) clearUsersDbCache();
        return { success: false, error: e.message || '加载用户数据库失败' };
      }
    })();
    usersDbPromise = promise;
    promise.then((res) => {
      if (!res || !res.success || usersDbPromise !== promise) return;
      if (usersDbReleaseTimer) clearTimeout(usersDbReleaseTimer);
      usersDbReleaseTimer = setTimeout(() => {
        if (usersDbPromise === promise) clearUsersDbCache();
      }, USERS_DB_CACHE_TTL_MS);
      if (typeof usersDbReleaseTimer.unref === 'function') usersDbReleaseTimer.unref();
    });
    return promise;
  });

  handleMainIpc('clear-session-cookies', async () => {
    try {
      const ses = session.defaultSession;
      if (ses) {
        await ses.cookies.flushStore();
        await ses.clearStorageData({ storages: ['cookies'] });
      }
      return { success: true };
    } catch (e) { return { success: false, error: e.message || '清除失败' }; }
  });

  return { clearUsersDbCache, pendingToolDraftClear };
}

module.exports = {
  USERS_DB_PASSPHRASE,
  USERS_DB_CACHE_TTL_MS,
  registerCacheAndData,
};
