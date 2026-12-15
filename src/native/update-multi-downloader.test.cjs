const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const axios = require('axios');

const {
  pickUpdateAsset,
  downloadFileMultiThreaded,
  computeFileSha512,
} = require('./update-multi-downloader');
const { createUpdateInstaller } = require('./app-update-installer');

function createRangeServer(payload, { supportRange = true, failFirstChunkIndex = -1 } = {}) {
  let rangeRequests = 0;
  let activeInFlight = 0;
  let maxConcurrent = 0;
  let failedOnce = false;
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (supportRange && range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) { res.writeHead(416); res.end(); return; }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const isProbe = start === 0 && end === 0;
      if (!isProbe) {
        rangeRequests++;
        activeInFlight++;
        if (activeInFlight > maxConcurrent) maxConcurrent = activeInFlight;
        if (failFirstChunkIndex >= 0 && !failedOnce && rangeRequests === failFirstChunkIndex + 1) {
          failedOnce = true;
          activeInFlight--;
          res.writeHead(503);
          res.end('transient');
          return;
        }
      }
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes',
      });
      setTimeout(() => {
        res.end(slice);
        if (!isProbe) activeInFlight--;
      }, isProbe ? 0 : 15);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  return {
    server,
    getStats: () => ({ rangeRequests, maxConcurrent }),
  };
}

test('pickUpdateAsset selects arm64 zip and builds GitHub release download URL', () => {
  const asset = pickUpdateAsset({
    version: '9.9.0',
    files: [
      { url: 'hongguo-downloader-9.9-mac-arm64.zip', sha512: 'abc==', size: 180000000 },
    ],
  }, { arch: 'arm64', expectedVersion: '9.9' });
  assert.deepEqual(asset, {
    url: 'https://github.com/angrydust/hongguo-drama/releases/download/v9.9/hongguo-downloader-9.9-mac-arm64.zip',
    fileName: 'hongguo-downloader-9.9-mac-arm64.zip',
    sha512: 'abc==',
    size: 180000000,
  });
});

test('downloadFileMultiThreaded downloads concurrently via 206 ranges, retries transient chunk errors, and verifies SHA512', async () => {
  const payload = crypto.randomBytes(512 * 1024 + 137);
  const expectedSha512 = crypto.createHash('sha512').update(payload).digest('base64');
  const { server, getStats } = createRangeServer(payload, { supportRange: true, failFirstChunkIndex: 1 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-multi-dl-'));
  const destPath = path.join(tmpDir, 'update.zip');
  const percents = [];

  try {
    const port = server.address().port;
    const out = await downloadFileMultiThreaded({
      url: `http://127.0.0.1:${port}/update.zip`,
      destPath,
      expectedSha512,
      expectedSize: payload.length,
      concurrency: 8,
      chunkSize: 64 * 1024,
      minMultiSize: 64 * 1024,
      axios,
      onProgress: p => percents.push(p.percent),
    });
    assert.equal(out, destPath);
    assert.equal(fs.readFileSync(destPath).equals(payload), true);
    assert.equal(await computeFileSha512(destPath), expectedSha512);
    assert.equal(percents.at(-1), 100);
    const stats = getStats();
    assert.ok(stats.rangeRequests >= 8, `expected >= 8 range requests, got ${stats.rangeRequests}`);
    assert.ok(stats.maxConcurrent >= 2, `expected concurrent range requests, got maxConcurrent=${stats.maxConcurrent}`);
    assert.equal(fs.readdirSync(tmpDir).filter(f => f.endsWith('.part')).length, 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('downloadFileMultiThreaded rejects SHA512 mismatch and cleans up temporary part file', async () => {
  const payload = crypto.randomBytes(128 * 1024);
  const { server } = createRangeServer(payload, { supportRange: false });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-multi-dl-bad-'));
  const destPath = path.join(tmpDir, 'update.zip');

  try {
    const port = server.address().port;
    await assert.rejects(
      () => downloadFileMultiThreaded({
        url: `http://127.0.0.1:${port}/update.zip`,
        destPath,
        expectedSha512: 'invalid-sha512',
        expectedSize: payload.length,
        axios,
      }),
      /SHA512 verification failed/,
    );
    assert.equal(fs.existsSync(destPath), false);
    assert.equal(fs.readdirSync(tmpDir).length, 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createUpdateInstaller uses multiDownload for unsigned macOS and falls back to electron-updater on failure', async () => {
  const makeUpdater = () => {
    const u = new EventEmitter();
    u.setFeedURL = () => {};
    u.checkForUpdates = async () => ({
      updateInfo: { version: '9.9.0', files: [{ url: 'hongguo-downloader-9.9-mac-arm64.zip', sha512: 'ok==', size: 10 }] },
      cancellationToken: { cancel() {} },
    });
    u.downloadCalls = 0;
    u.downloadUpdate = async () => {
      u.downloadCalls++;
      return ['/tmp/fallback.zip'];
    };
    return u;
  };

  // Case 1: multiDownload succeeds -> electron-updater downloadUpdate is skipped
  const u1 = makeUpdater();
  let multiCalls = 0;
  let installedZip = '';
  const states1 = [];
  const installer1 = createUpdateInstaller({
    updater: u1,
    currentVersion: '9.8.0',
    isEnabled: () => true,
    installBlocker: () => '',
    emit: s => states1.push(s),
    macSelfReplace: {
      shouldUse: () => true,
      install: async ({ zipPath }) => { installedZip = zipPath; return { handedOff: true }; },
    },
    multiDownload: async ({ onProgress }) => {
      multiCalls++;
      onProgress({ percent: 50 });
      return '/tmp/multi-9.9.zip';
    },
  });
  const res1 = await installer1.download('9.9');
  assert.equal(res1.success, true);
  assert.equal(multiCalls, 1);
  assert.equal(u1.downloadCalls, 0);
  assert.ok(states1.some(s => s.status === 'downloading' && s.percent === 50));
  installer1.install();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(installedZip, '/tmp/multi-9.9.zip');

  // Case 2: multiDownload fails -> transparently falls back to electron-updater
  const u2 = makeUpdater();
  const installer2 = createUpdateInstaller({
    updater: u2,
    currentVersion: '9.8.0',
    isEnabled: () => true,
    installBlocker: () => '',
    emit: () => {},
    macSelfReplace: { shouldUse: () => true, install: async () => ({ handedOff: true }) },
    multiDownload: async () => { throw new Error('range blocked'); },
  });
  const res2 = await installer2.download('9.9');
  assert.equal(res2.success, true);
  assert.equal(u2.downloadCalls, 1);
});
