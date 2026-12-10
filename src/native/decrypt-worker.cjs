const fs = require('node:fs');
const os = require('node:os');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

const MAX_POOL_WORKERS = Math.max(4, Math.min(20, (os.cpus()?.length || 4) * 2));
const IDLE_TIMEOUT_MS = 30000;

function transferableArrayBuffer(value) {
  if (!value || !ArrayBuffer.isView(value)) return null;
  if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && !(value.buffer instanceof SharedArrayBuffer)) {
    return value.buffer;
  }
  return null;
}

if (isMainThread) {
  const idleWorkers = [];
  const pendingJobs = [];
  let activeWorkers = 0;

  function clearIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function releaseWorker(entry, destroy = false) {
    clearIdleTimer(entry);
    if (destroy || entry.terminated) {
      entry.terminated = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
      entry.worker.terminate().catch(() => {});
      dispatch();
      return;
    }
    if (pendingJobs.length > 0) {
      const next = pendingJobs.shift();
      runOnWorker(entry, next);
      return;
    }
    entry.idleTimer = setTimeout(() => {
      const idx = idleWorkers.indexOf(entry);
      if (idx >= 0) idleWorkers.splice(idx, 1);
      entry.terminated = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
      entry.worker.terminate().catch(() => {});
    }, IDLE_TIMEOUT_MS);
    entry.idleTimer.unref?.();
    idleWorkers.push(entry);
  }

  function createWorkerEntry() {
    const worker = new Worker(__filename);
    worker.unref?.();
    activeWorkers++;
    return { worker, idleTimer: null, terminated: false };
  }

  function runOnWorker(entry, job) {
    const { payload, signal, cancelToken, resolve, reject } = job;
    if (signal?.aborted || cancelToken?.reason) {
      releaseWorker(entry, false);
      reject(new Error('已取消'));
      return;
    }
    let settled = false;
    const cleanupListeners = () => {
      signal?.removeEventListener('abort', onCancel);
      cancelToken?.unsubscribe?.(onCancel);
      entry.worker.removeListener('message', onMessage);
      entry.worker.removeListener('error', onError);
      entry.worker.removeListener('exit', onExit);
    };
    const finish = (error, result, destroyWorker = false) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      releaseWorker(entry, destroyWorker);
      if (error) reject(error);
      else resolve(result?.buffer ? Buffer.from(result.buffer.buffer, result.buffer.byteOffset, result.buffer.byteLength) : undefined);
    };
    const onCancel = () => {
      // Terminate only this busy worker so temporary files are closed before caller cleanup.
      if (settled) return;
      settled = true;
      cleanupListeners();
      entry.terminated = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
      entry.worker.terminate().catch(() => {}).finally(() => {
        if (payload?.dstPath) {
          try { fs.unlinkSync(payload.dstPath); } catch (_) {}
        }
        dispatch();
        reject(new Error('已取消'));
      });
    };
    const onMessage = (result) => finish(result?.error ? new Error(result.error) : null, result, false);
    const onError = (error) => finish(error, null, true);
    const onExit = (code) => { if (!settled) finish(new Error(`视频处理意外中断（${code}）`), null, true); };

    signal?.addEventListener('abort', onCancel, { once: true });
    cancelToken?.subscribe?.(onCancel);
    entry.worker.once('message', onMessage);
    entry.worker.once('error', onError);
    entry.worker.once('exit', onExit);

    const transferList = [];
    const inputBuf = transferableArrayBuffer(payload?.buffer);
    if (inputBuf) transferList.push(inputBuf);
    entry.worker.postMessage(payload, transferList);
  }

  function dispatch() {
    while (pendingJobs.length > 0) {
      let entry = idleWorkers.pop();
      if (entry) {
        clearIdleTimer(entry);
        if (entry.terminated) continue;
      } else if (activeWorkers < MAX_POOL_WORKERS) {
        entry = createWorkerEntry();
      } else {
        break;
      }
      const job = pendingJobs.shift();
      runOnWorker(entry, job);
    }
  }

  // Reusable worker thread pool: avoids spawning/destroying a V8 isolate per episode under 20x concurrency.
  function decryptInWorker(payload, { signal, cancelToken } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted || cancelToken?.reason) return reject(new Error('已取消'));
      const job = { payload, signal, cancelToken, resolve, reject };
      const onQueuedCancel = () => {
        const idx = pendingJobs.indexOf(job);
        if (idx >= 0) {
          pendingJobs.splice(idx, 1);
          signal?.removeEventListener('abort', onQueuedCancel);
          cancelToken?.unsubscribe?.(onQueuedCancel);
          reject(new Error('已取消'));
        }
      };
      signal?.addEventListener('abort', onQueuedCancel, { once: true });
      cancelToken?.subscribe?.(onQueuedCancel);
      pendingJobs.push(job);
      dispatch();
    });
  }

  module.exports = { decryptInWorker };
} else {
  const native = require('./hongguo');
  parentPort.on('message', (data) => {
    try {
      const key = Buffer.from(data.key);
      if (data.srcPath) {
        native.decryptMp4File(data.srcPath, data.dstPath, key);
        parentPort.postMessage({ done: true });
      } else {
        const input = Buffer.isBuffer(data.buffer)
          ? data.buffer
          : Buffer.from(data.buffer.buffer, data.buffer.byteOffset, data.buffer.byteLength);
        const result = native.decryptMp4Buffer(input, key);
        const outBuf = transferableArrayBuffer(result);
        if (outBuf) parentPort.postMessage({ buffer: result }, [outBuf]);
        else parentPort.postMessage({ buffer: result });
      }
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  });
}
