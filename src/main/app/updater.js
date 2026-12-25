'use strict';

const fsCb = require('fs');
const path = require('path');

function createUpdater({
  app,
  dialog,
  handleMainIpc,
  getMainWindow,
  getGitlabLatestPackage,
  ensureFlushedBeforeQuit,
  closeAuxiliaryWindows,
  getUserStore,
  updateCheckIntervalMs,
  updateFirstCheckDelayMs,
}) {
  let autoUpdater;
  let autoUpdaterLoaded = false;
  let updateDownloaded = false;
  let autoUpdateEnabled = false;
  let updateCheckTimer = null;
  let updatePingTimer = null;
  let isDownloading = false;
  let isInstallingUpdate = false;

  function getAutoUpdater() {
    if (!autoUpdaterLoaded) {
      autoUpdaterLoaded = true;
      try { ({ autoUpdater } = require('electron-updater')); } catch { autoUpdater = null; }
    }
    return autoUpdater;
  }

  function sendStatus(payload) {
    const mainWindow = getMainWindow();
    if (mainWindow) mainWindow.webContents.send('update-status', payload);
  }

  // electron-updater 的更新源固定指向 GitLab 项目 886 的 latest/ 包目录。
  function applyUpdateFeedUrl() {
    if (!app.isPackaged) return;
    const updater = getAutoUpdater();
    if (!updater) return;
    const feedUrl = getGitlabLatestPackage();
    updater.setFeedURL({ provider: 'generic', url: feedUrl });
    console.log('[Updater] 更新源已设为:', feedUrl);
  }

  function stopUpdateCheckTimer() {
    if (updateCheckTimer) {
      clearInterval(updateCheckTimer);
      updateCheckTimer = null;
    }
  }

  function startUpdateCheckTimer() {
    stopUpdateCheckTimer();
    if (!app.isPackaged || !autoUpdateEnabled) return;
    updateCheckTimer = setInterval(() => {
      if (!updateDownloaded) {
        const u = getAutoUpdater();
        if (u) {
          u.checkForUpdates().catch((err) => {
            console.error('[Updater] 定时检查更新失败:', err.message);
          });
        }
      }
    }, updateCheckIntervalMs);
    if (typeof updateCheckTimer.unref === 'function') updateCheckTimer.unref();
  }

  async function performQuitAndInstall() {
    if (isInstallingUpdate) return;
    isInstallingUpdate = true;
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      try {
        const pendingDir = path.join(app.getPath('userData'), '..', '.cache', '7fa4-chat-updater', 'pending');
        const pendingFiles = fsCb.readdirSync(pendingDir).filter((f) => f.endsWith('.AppImage'));
        if (pendingFiles.length > 0) {
          const newAppImage = path.join(pendingDir, pendingFiles[0]);
          const newPath = path.join(path.dirname(process.env.APPIMAGE), pendingFiles[0]);
          try { fsCb.unlinkSync(newPath); } catch {}
          fsCb.copyFileSync(newAppImage, newPath);
          fsCb.chmodSync(newPath, 0o755);
          console.log('[Updater] 新 AppImage 已复制到:', newPath);
        } else {
          console.warn('[Updater] pending 目录中没有找到 AppImage 文件');
        }
      } catch (e) {
        console.error('[Updater] 复制新 AppImage 失败:', e.message);
      }
    }
    app.isQuitting = true;
    await ensureFlushedBeforeQuit();
    closeAuxiliaryWindows();
    const userStore = getUserStore();
    if (userStore) {
      try { userStore.checkpoint(); } catch {}
      try { userStore.close(); } catch {}
    }
    try {
      const updater = getAutoUpdater();
      if (!updater) {
        app.quit();
        return;
      }
      updater.quitAndInstall();
    } catch (e) {
      console.error('[Updater] quitAndInstall 失败:', e.message);
      app.quit();
    }
  }

  function initAutoUpdater() {
    if (!app.isPackaged) return;
    const updater = getAutoUpdater();
    if (!updater) return;

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    applyUpdateFeedUrl();

    updater.on('checking-for-update', () => {
      console.log('[Updater] 正在检查更新...');
      sendStatus({ status: 'checking' });
    });

    updater.on('update-available', (info) => {
      console.log('[Updater] 发现新版本:', info.version);
      if (!isDownloading && !updateDownloaded) sendStatus({ status: 'available', info });
      if (autoUpdateEnabled && !isDownloading && !updateDownloaded) {
        isDownloading = true;
        sendStatus({ status: 'downloading', progress: { percent: 0 } });
        updater.downloadUpdate().catch((err) => {
          console.error('[Updater] 自动下载失败:', err.message);
          isDownloading = false;
        });
      }
    });

    updater.on('update-not-available', (info) => {
      console.log('[Updater] 当前已是最新版本');
      sendStatus({ status: 'not-available', info });
    });

    updater.on('error', (err) => {
      console.error('[Updater] 更新错误:', err.message);
      isDownloading = false;
      sendStatus({ status: 'error', error: err.message });
    });

    updater.on('download-progress', (progress) => {
      console.log(`[Updater] 下载进度: ${progress.percent.toFixed(1)}%`);
      sendStatus({ status: 'downloading', progress });
    });

    updater.on('update-downloaded', (info) => {
      console.log('[Updater] 更新下载完成:', info.version);
      if (process.platform === 'linux') {
        try {
          const pendingDir = path.join(app.getPath('userData'), '..', '.cache', '7fa4-chat-updater', 'pending');
          const pendingFiles = fsCb.readdirSync(pendingDir).filter((f) => f.endsWith('.AppImage'));
          if (pendingFiles.length === 0) {
            console.error('[Updater] 下载完成但 pending 目录为空，可能下载失败');
            isDownloading = false;
            sendStatus({ status: 'error', error: '下载文件未找到' });
            return;
          }
          const filePath = path.join(pendingDir, pendingFiles[0]);
          const stat = fsCb.statSync(filePath);
          if (stat.size < 1024 * 1024) {
            console.error('[Updater] 下载文件过小:', stat.size, 'bytes');
            isDownloading = false;
            sendStatus({ status: 'error', error: '下载文件不完整' });
            return;
          }
          console.log('[Updater] 下载文件验证通过:', filePath, stat.size, 'bytes');
        } catch (e) {
          console.error('[Updater] 验证下载文件失败:', e.message);
        }
      }
      updateDownloaded = true;
      isDownloading = false;
      sendStatus({ status: 'downloaded', info });
      if (autoUpdateEnabled) {
        dialog.showMessageBox(getMainWindow(), {
          type: 'info',
          title: '更新就绪',
          message: `新版本 v${info.version} 已下载完成`,
          detail: '重启应用以完成更新',
          buttons: ['稍后重启', '立即重启'],
          defaultId: 1,
          noLink: true,
        }).then(({ response }) => {
          if (response === 1) performQuitAndInstall();
        });
      }
    });

    if (updatePingTimer) clearTimeout(updatePingTimer);
    updatePingTimer = setTimeout(() => {
      updatePingTimer = null;
      if (!updateDownloaded && autoUpdateEnabled) {
        const u = getAutoUpdater();
        if (u) {
          u.checkForUpdates().catch((err) => {
            console.error('[Updater] 检查更新失败:', err.message);
          });
        }
      }
    }, updateFirstCheckDelayMs);
    if (typeof updatePingTimer.unref === 'function') updatePingTimer.unref();

    startUpdateCheckTimer();
  }

  handleMainIpc('check-for-update', async () => {
    const updater = app.isPackaged ? getAutoUpdater() : null;
    if (!updater) return { status: 'not-packaged' };
    try {
      const result = await updater.checkForUpdates();
      return { status: 'checking', version: result.updateInfo.version };
    } catch (e) {
      return { status: 'error', error: e.message };
    }
  });

  handleMainIpc('download-update', async () => {
    const updater = app.isPackaged ? getAutoUpdater() : null;
    if (!updater) return { status: 'not-packaged' };
    try {
      await updater.downloadUpdate();
      return { status: 'downloading' };
    } catch (e) {
      return { status: 'error', error: e.message };
    }
  });

  handleMainIpc('install-update', () => {
    if (!updateDownloaded) return;
    return performQuitAndInstall();
  });

  return {
    getAutoUpdater,
    isEnabled: () => autoUpdateEnabled,
    setEnabled: (enabled) => {
      autoUpdateEnabled = !!enabled;
      if (autoUpdateEnabled) startUpdateCheckTimer();
      else stopUpdateCheckTimer();
    },
    setInitialEnabled: (enabled) => { autoUpdateEnabled = !!enabled; },
    applyUpdateFeedUrl,
    initAutoUpdater,
    startUpdateCheckTimer,
    stopUpdateCheckTimer,
    performQuitAndInstall,
  };
}

module.exports = { createUpdater };
