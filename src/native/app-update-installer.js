const { availableRelease } = require('./app-update');

function createUpdateInstaller({ updater, currentVersion, isEnabled, installBlocker, emit, macSelfReplace = null, multiDownload = null }) {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  updater.disableWebInstaller = true;
  // Release ZIPs are rebuilt after notarization; their old blockmaps are invalid.
  updater.disableDifferentialDownload = true;
  updater.logger = null;
  updater.setFeedURL({ provider: 'github', owner: 'angrydust', repo: 'hongguo-drama' });
  let state = { supported: true, reason: '', status: 'idle', version: null, percent: 0, error: '', downloaded: false };
  let operation = null, cancellationToken = null, abortController = null, generation = 0, operationGeneration = 0;
  let nativeInstallListener = null, nativeReadyVersion = null, downloadedFile = '';
  const getState = () => ({ ...state });
  const update = patch => { state = { ...state, ...patch }; emit(getState()); };
  const fail = error => ({ success: false, error, state: getState() });
  updater.on('download-progress', progress => {
    if (state.status !== 'downloading' || !isEnabled()) return;
    const percent = Math.max(0, Math.min(100, Math.floor(Number(progress.percent) || 0)));
    if (percent !== state.percent) update({ percent });
  });
  updater.on('update-downloaded', info => {
    if (state.status !== 'downloading' || operationGeneration !== generation || !isEnabled()) return;
    if (typeof info?.downloadedFile === 'string' && info.downloadedFile) downloadedFile = info.downloadedFile;
  });
  const formatDownloadError = err => {
    const raw = String(err?.message || err || '');
    if (/404|Cannot find latest(?:-[a-z]+)?\.yml/i.test(raw)) {
      return '新版本安装包尚未上传完成，请稍后重试或前往发布页查看。';
    }
    return '更新下载或校验失败，请检查网络后重试。';
  };
  updater.on('error', err => {
    if (!['checking', 'downloading', 'installing'].includes(state.status) || !isEnabled()) return;
    clearNativeInstall();
    nativeReadyVersion = null;
    update({ status: 'error', error: state.status === 'installing'
      ? '安装更新失败，当前版本仍可使用。请重试或前往发布页下载安装。'
      : formatDownloadError(err) });
  });
  function cancel() {
    generation++;
    clearNativeInstall();
    nativeReadyVersion = null;
    downloadedFile = '';
    update({ status: 'idle', version: null, percent: 0, error: '', downloaded: false });
    cancellationToken?.cancel();
    abortController?.abort();
    return { success: true, state: getState() };
  }
  function download(expectedVersion) {
    if (!isEnabled()) return Promise.resolve(fail('自动检测更新已关闭，请先在设置中开启。'));
    if (state.status === 'installing') return Promise.resolve(fail('正在安装更新。'));
    // The updater shares request state; finish cancelled work before starting a retry.
    if (operation) {
      if (operationGeneration === generation) return operation;
      const queuedGeneration = generation;
      return operation.then(() => queuedGeneration === generation ? download(expectedVersion) : fail('更新已取消。'));
    }
    if (state.downloaded && state.version === expectedVersion) return Promise.resolve({ success: true, state: getState() });
    const request = ++generation;
    operationGeneration = request;
    downloadedFile = '';
    update({ status: 'checking', version: expectedVersion, percent: 0, error: '', downloaded: false });
    operation = (async () => {
      try {
        const result = await updater.checkForUpdates();
        if (request !== generation || !isEnabled()) { result?.cancellationToken?.cancel(); return fail('更新已取消。'); }
        const release = availableRelease({ tag_name: result?.updateInfo?.version }, currentVersion);
        if (!release || release.version !== expectedVersion) {
          update({ status: 'error', error: '新版信息已变化，请重新检查更新。' });
          return fail(state.error);
        }
        cancellationToken = result.cancellationToken;
        update({ status: 'downloading' });
        let usedMulti = false;
        if (typeof multiDownload === 'function' && macSelfReplace?.shouldUse?.()) {
          abortController = new AbortController();
          try {
            const multiFile = await multiDownload({
              updateInfo: result.updateInfo,
              expectedVersion,
              signal: abortController.signal,
              onProgress: progress => {
                if (request !== generation || state.status !== 'downloading' || !isEnabled()) return;
                const percent = Math.max(0, Math.min(100, Math.floor(Number(progress?.percent) || 0)));
                if (percent !== state.percent) update({ percent });
              },
            });
            if (request !== generation || !isEnabled()) return fail('更新已取消。');
            if (typeof multiFile === 'string' && multiFile) {
              downloadedFile = multiFile;
              usedMulti = true;
            }
          } catch (multiErr) {
            if (request !== generation || !isEnabled() || abortController.signal.aborted) {
              return fail('更新已取消。');
            }
            // Fall back to electron-updater single-stream download on unexpected range/network errors.
            update({ percent: 0 });
          } finally {
            abortController = null;
          }
        }
        if (!usedMulti) {
          const files = await updater.downloadUpdate(cancellationToken);
          if (request !== generation || !isEnabled()) return fail('更新已取消。');
          if (!downloadedFile && Array.isArray(files) && typeof files[0] === 'string') downloadedFile = files[0];
        }
        // Only this operation's verified completion can make the update installable.
        update({ status: 'downloaded', percent: 100, error: '', downloaded: true });
        return { success: true, state: getState() };
      } catch (err) {
        if (request !== generation || !isEnabled()) return fail('更新已取消。');
        downloadedFile = '';
        update({ status: 'error', error: formatDownloadError(err) });
        return fail(state.error);
      }
    })().finally(() => { operation = null; cancellationToken = null; abortController = null; });
    return operation;
  }
  function clearNativeInstall() {
    if (nativeInstallListener) updater.nativeUpdater.removeListener('update-downloaded', nativeInstallListener);
    nativeInstallListener = null;
  }
  function finishInstall() {
    clearNativeInstall();
    if (!isEnabled() || state.status !== 'installing') return;
    const blocked = installBlocker();
    if (blocked) { update({ status: 'downloaded', error: blocked }); return; }
    if (macSelfReplace && macSelfReplace.shouldUse?.()) {
      const installGen = generation;
      const version = state.version;
      updater.closeServerIfExists?.();
      Promise.resolve().then(() => macSelfReplace.install({
        zipPath: downloadedFile,
        expectedVersion: version,
        canProceed: () => {
          if (installGen !== generation || !isEnabled() || state.status !== 'installing') return false;
          const lateBlock = installBlocker();
          if (lateBlock) { update({ status: 'downloaded', error: lateBlock }); return false; }
          return true;
        },
      })).catch(err => {
        if (installGen !== generation || !isEnabled() || state.status !== 'installing') return;
        const message = typeof err?.userMessage === 'string' && err.userMessage
          ? err.userMessage
          : '安装更新失败，当前版本仍可使用。请重试或前往发布页下载安装。';
        update({ status: 'error', error: message });
      });
      return;
    }
    try {
      if (updater.nativeUpdater && nativeReadyVersion !== state.version) {
        const version = state.version;
        // MacUpdater's implicit deferred quit listener survives errors; own its lifetime instead.
        nativeInstallListener = () => { nativeReadyVersion = version; finishInstall(); };
        updater.nativeUpdater.once('update-downloaded', nativeInstallListener);
        updater.nativeUpdater.checkForUpdates();
      } else updater.quitAndInstall(false, true);
    } catch (_) {
      clearNativeInstall();
      update({ status: 'error', error: '无法启动更新安装，请重试或前往发布页下载安装。' });
    }
  }
  function install() {
    if (!isEnabled() || !state.downloaded || !['downloaded', 'error'].includes(state.status)) return fail('请先完成更新下载。');
    const blocked = installBlocker();
    if (blocked) return fail(blocked);
    update({ status: 'installing', error: '' });
    // Finish the IPC response before starting native preparation or quitting.
    setImmediate(finishInstall);
    return { success: true, state: getState() };
  }
  return { getState, download, install, cancel };
}

module.exports = { createUpdateInstaller };
