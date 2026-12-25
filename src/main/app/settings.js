'use strict';

const fs = require('fs').promises;
const path = require('path');

// ========== 密码加密存储（safeStorage：Windows DPAPI / macOS Keychain / Linux keyring） ==========
const PWD_ENC_PREFIX = 'enc7f:';

function cloneCredsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [sid, rec] of Object.entries(raw)) {
    if (!sid || !rec || typeof rec !== 'object') continue;
    out[sid] = {
      keepLogin: !!rec.keepLogin,
      username: typeof rec.username === 'string' ? rec.username : '',
      password: typeof rec.password === 'string' ? rec.password : '',
    };
  }
  return out;
}

function createSettings({
  app,
  safeStorage,
  session,
  normalizeServerUrl,
  deriveServerIdFromUrl,
  DEFAULT_OJ_URL,
  handleMainIpc,
  hooks,
}) {
  let cachedSetting = null;

  function encryptPassword(value) {
    if (typeof value !== 'string' || !value) return value;
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return PWD_ENC_PREFIX + safeStorage.encryptString(value).toString('base64');
      }
      console.warn('[setting] safeStorage 不可用，密码将以明文保存（Linux 无 keyring 时）');
    } catch (e) {
      console.error('[setting] 密码加密失败，回退明文:', e.message);
    }
    return value;
  }

  function decryptPassword(value) {
    if (typeof value !== 'string' || !value.startsWith(PWD_ENC_PREFIX)) return value;
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(PWD_ENC_PREFIX.length), 'base64'));
    } catch (e) {
      console.error('[setting] 密码解密失败（keyring 变化？）:', e.message);
      return '';
    }
  }

  async function loadSettingFromFile() {
    try {
      const filePath = path.join(app.getPath('userData'), 'setting.7c');
      const content = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(content);
      if (parsed.loginPassword) parsed.loginPassword = decryptPassword(parsed.loginPassword);
      const creds = cloneCredsMap(parsed.credentialsByServer);
      for (const sid of Object.keys(creds)) {
        if (creds[sid].password) creds[sid].password = decryptPassword(creds[sid].password);
      }
      // 迁移旧版全局凭据到对应 serverId 槽位
      const legacySid = deriveServerIdFromUrl(normalizeServerUrl(parsed.apiUrl || DEFAULT_OJ_URL));
      if (!creds[legacySid] && (parsed.loginUsername || parsed.loginPassword)) {
        creds[legacySid] = {
          keepLogin: !!parsed.keepLogin,
          username: typeof parsed.loginUsername === 'string' ? parsed.loginUsername : '',
          password: typeof parsed.loginPassword === 'string' ? parsed.loginPassword : '',
        };
      }
      parsed.credentialsByServer = creds;
      cachedSetting = parsed;
    } catch {
      cachedSetting = { credentialsByServer: {} };
    }
    return cachedSetting;
  }

  async function saveSettingToFile(data) {
    const nextData = { ...(data || {}) };
    nextData.credentialsByServer = cloneCredsMap(
      nextData.credentialsByServer || (cachedSetting && cachedSetting.credentialsByServer),
    );
    cachedSetting = nextData;
    try {
      const filePath = path.join(app.getPath('userData'), 'setting.7c');
      const toSave = { ...nextData };
      if (toSave.loginPassword) toSave.loginPassword = encryptPassword(toSave.loginPassword);
      const encCreds = {};
      for (const [sid, rec] of Object.entries(nextData.credentialsByServer || {})) {
        encCreds[sid] = {
          keepLogin: !!rec.keepLogin,
          username: rec.username || '',
          password: rec.password ? encryptPassword(rec.password) : '',
        };
      }
      toSave.credentialsByServer = encCreds;
      await fs.writeFile(filePath, JSON.stringify(toSave), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  handleMainIpc('load-setting', async () => {
    if (!cachedSetting) await loadSettingFromFile();
    return JSON.parse(JSON.stringify(cachedSetting));
  });

  handleMainIpc('save-setting', async (event, data) => {
    const prevSetting = cachedSetting ? JSON.parse(JSON.stringify(cachedSetting)) : { credentialsByServer: {} };
    const oldMinimizeToTray = hooks.getMinimizeToTray();
    const oldApiUrl = prevSetting.apiUrl;
    const oldAutoUpdate = hooks.getAutoUpdateEnabled();
    const oldLaunchAtStartup = prevSetting.launchAtStartup !== false;
    const currentServerId = hooks.getCurrentServerId();
    const apiChanged = data && data.apiUrl !== undefined && data.apiUrl !== oldApiUrl;
    const nextApiUrl = apiChanged ? normalizeServerUrl(data.apiUrl) : oldApiUrl;
    const nextServerId = apiChanged ? deriveServerIdFromUrl(nextApiUrl) : currentServerId;
    const serverChanged = apiChanged && nextServerId !== currentServerId;

    // 合并按 serverId 隔离的凭据：
    // - 同 server 保存时，把顶层 keepLogin/loginUsername/loginPassword 同步进 credentialsByServer[currentServerId]
    // - 切换 server 时，先把旧 server 的凭据保留在 prevServerId 下，再用 nextServerId 的凭据回填顶层字段
    const merged = { ...(data || {}) };
    const creds = cloneCredsMap(prevSetting.credentialsByServer);
    const incomingCreds = cloneCredsMap(data && data.credentialsByServer);
    Object.assign(creds, incomingCreds);
    if (!serverChanged) {
      if (merged.keepLogin === false && !merged.loginUsername && !merged.loginPassword) {
        delete creds[currentServerId];
      } else if (merged.keepLogin || merged.loginUsername || merged.loginPassword) {
        creds[currentServerId] = {
          keepLogin: !!merged.keepLogin,
          username: merged.loginUsername || '',
          password: merged.loginPassword || '',
        };
      }
    } else {
      const nextCred = creds[nextServerId] || { keepLogin: false, username: '', password: '' };
      merged.keepLogin = !!nextCred.keepLogin;
      merged.loginUsername = nextCred.username || '';
      merged.loginPassword = nextCred.password || '';
      merged.apiUrl = nextApiUrl;
      merged.serverId = nextServerId;
    }
    merged.credentialsByServer = creds;

    const result = await saveSettingToFile(merged);
    if (data && data.minimizeToTray !== undefined && data.minimizeToTray !== oldMinimizeToTray) {
      hooks.setMinimizeToTray(data.minimizeToTray);
    }
    if (data && data.theme !== undefined) {
      hooks.onThemeChanged();
    }
    if (data && data.launchAtStartup !== undefined && (data.launchAtStartup !== false) !== oldLaunchAtStartup) {
      await hooks.applyLaunchAtStartup(data.launchAtStartup !== false);
    }
    if (apiChanged) {
      const prevApiUrl = hooks.getCurrentApiUrl();
      const prevServerId = hooks.getCurrentServerId();
      hooks.setCurrentApiUrl(nextApiUrl);
      try {
        await hooks.restartProxyServer();
      } catch (e) {
        console.error('[Server] 切换后端重启代理失败，已回滚:', e && e.message);
        hooks.setCurrentApiUrl(prevApiUrl);
        hooks.setCurrentServerId(prevServerId);
        await saveSettingToFile({ ...prevSetting, apiUrl: prevApiUrl, serverId: prevServerId }).catch(() => {});
        try { await hooks.startProxyServer(); } catch {}
        return { success: false, error: `切换后端失败，已回滚至原地址: ${(e && e.message) || '未知错误'}` };
      }
      if (serverChanged) {
        const hasSavedCred = !!(merged.keepLogin && merged.loginUsername && merged.loginPassword);
        try {
          if (session.defaultSession && typeof session.defaultSession.clearStorageData === 'function') {
            await session.defaultSession.clearStorageData({ storages: ['cookies'] });
          }
        } catch {}
        await hooks.onServerChanged(nextServerId, hasSavedCred);
      } else {
        hooks.onApiUrlChangedSameServer();
      }
      hooks.onApiChangedCheckUpdate();
    }
    if (data && data.autoUpdate !== undefined && data.autoUpdate !== oldAutoUpdate) {
      hooks.onAutoUpdateChanged(data.autoUpdate);
    }
    const toolWindowManager = hooks.getToolWindowManager();
    if (toolWindowManager && data && typeof data === 'object') {
      toolWindowManager.broadcast('tool-theme-changed', {
        theme: data.theme || 'default',
        customVars: data.customVars || null,
      });
    }
    return result;
  });

  return {
    PWD_ENC_PREFIX,
    getCachedSetting: () => cachedSetting,
    loadSettingFromFile,
    saveSettingToFile,
    encryptPassword,
    decryptPassword,
    cloneCredsMap,
  };
}

module.exports = {
  PWD_ENC_PREFIX,
  cloneCredsMap,
  createSettings,
};
