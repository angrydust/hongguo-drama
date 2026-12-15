const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CONCURRENCY = 8;
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB per range chunk
const MIN_MULTI_SIZE = 4 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;

function isAbortError(err) {
  return Boolean(
    err && (
      err.name === 'AbortError'
      || err.name === 'CanceledError'
      || err.code === 'ERR_CANCELED'
      || err.code === 'ABORT_ERR'
    )
  );
}

function parseContentRangeTotal(headerValue) {
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(headerValue || ''));
  if (!match) return 0;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

function pickUpdateAsset(updateInfo, { arch = process.arch, expectedVersion = '', owner = 'angrydust', repo = 'hongguo-drama' } = {}) {
  if (!updateInfo || typeof updateInfo !== 'object') return null;
  const files = Array.isArray(updateInfo.files) ? updateInfo.files : [];
  const candidates = files.filter(f => f && typeof f.url === 'string' && f.url.trim());
  const zipCandidates = candidates.filter(f => /\.zip(?:$|\?)/i.test(f.url));
  const pool = zipCandidates.length ? zipCandidates : candidates;

  let chosen = null;
  if (arch === 'arm64') {
    chosen = pool.find(f => /arm64/i.test(f.url)) || pool[0] || null;
  } else if (arch === 'x64') {
    chosen = pool.find(f => /x64|x86_64/i.test(f.url)) || pool[0] || null;
  } else {
    chosen = pool[0] || null;
  }

  if (!chosen && typeof updateInfo.path === 'string' && updateInfo.path.trim()) {
    chosen = {
      url: updateInfo.path.trim(),
      sha512: updateInfo.sha512 || '',
      size: Number(updateInfo.size) || 0,
    };
  }
  if (!chosen || !chosen.url) return null;

  const rawUrl = String(chosen.url).trim();
  const sha512 = String(chosen.sha512 || updateInfo.sha512 || '').trim();
  const size = Number(chosen.size) || 0;
  let downloadUrl = rawUrl;
  let fileName = path.basename(rawUrl.split('?')[0]);

  if (!/^https?:\/\//i.test(rawUrl)) {
    const versionTag = String(expectedVersion || updateInfo.version || '').trim().replace(/^v/i, '').replace(/^(\d+\.\d+)\.0$/, '$1');
    if (!versionTag) return null;
    fileName = path.basename(rawUrl);
    downloadUrl = `https://github.com/${owner}/${repo}/releases/download/v${encodeURIComponent(versionTag)}/${encodeURIComponent(fileName)}`;
  }

  return { url: downloadUrl, fileName, sha512, size };
}

function computeFileSha512(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

async function probeRangeSupport({ url, axios, signal }) {
  const res = await axios.get(url, {
    responseType: 'stream',
    headers: {
      Range: 'bytes=0-0',
      'User-Agent': 'Hongguo-Drama-Updater',
    },
    signal,
    timeout: 20000,
    maxRedirects: 8,
    validateStatus: s => s === 200 || s === 206,
  });
  // Drain/destroy the 1-byte probe stream immediately to free the socket.
  try { res.data?.destroy?.(); } catch {}

  const finalUrl = res.request?.res?.responseUrl || res.config?.url || url;
  if (res.status === 206) {
    const total = parseContentRangeTotal(res.headers?.['content-range']);
    if (total > 0) return { supportsRange: true, total, finalUrl };
  }
  const cl = Number(res.headers?.['content-length']) || 0;
  return { supportsRange: false, total: cl, finalUrl };
}

async function downloadSingleStream({ url, partPath, totalHint, axios, signal, onBytes }) {
  const res = await axios.get(url, {
    responseType: 'stream',
    headers: { 'User-Agent': 'Hongguo-Drama-Updater' },
    signal,
    timeout: 60000,
    maxRedirects: 8,
    validateStatus: s => s >= 200 && s < 300,
  });
  const total = Number(res.headers?.['content-length']) || totalHint || 0;
  let transferred = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(partPath);
    const onAbort = () => {
      try { res.data?.destroy?.(); } catch {}
      try { out.destroy(); } catch {}
      const err = new Error('Download aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    res.data.on('data', chunk => {
      transferred += chunk.length;
      onBytes(transferred, total);
    });
    res.data.on('error', err => { cleanup(); out.destroy(); reject(err); });
    out.on('error', err => { cleanup(); try { res.data?.destroy?.(); } catch {} reject(err); });
    out.on('finish', () => { cleanup(); resolve(); });
    res.data.pipe(out);
  });
  return transferred;
}

async function downloadRangeChunk({ url, partPath, start, end, axios, signal, onChunkBytes }) {
  const expectedLen = end - start + 1;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    if (signal?.aborted) {
      const err = new Error('Download aborted');
      err.name = 'AbortError';
      throw err;
    }
    let written = 0;
    try {
      const res = await axios.get(url, {
        responseType: 'stream',
        headers: {
          Range: `bytes=${start}-${end}`,
          'User-Agent': 'Hongguo-Drama-Updater',
        },
        signal,
        timeout: 45000,
        maxRedirects: 8,
        validateStatus: s => s === 206,
      });
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(partPath, { flags: 'r+', start, autoClose: true });
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          if (err) {
            try { res.data?.destroy?.(); } catch {}
            try { out.destroy(); } catch {}
            reject(err);
          } else {
            resolve();
          }
        };
        const onAbort = () => {
          const err = new Error('Download aborted');
          err.name = 'AbortError';
          finish(err);
        };
        if (signal) {
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
        res.data.on('data', chunk => {
          written += chunk.length;
          onChunkBytes(written);
        });
        res.data.on('error', finish);
        out.on('error', finish);
        out.on('finish', () => {
          if (written !== expectedLen) {
            finish(new Error(`Incomplete range chunk: expected ${expectedLen}, got ${written}`));
          } else {
            finish(null);
          }
        });
        res.data.pipe(out);
      });
      return;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      lastErr = err;
      onChunkBytes(0);
      if (attempt < MAX_CHUNK_RETRIES) {
        await new Promise(r => setTimeout(r, 300 * attempt));
      }
    }
  }
  throw lastErr || new Error('Range chunk download failed');
}

async function downloadFileMultiThreaded({
  url,
  destPath,
  expectedSha512 = '',
  expectedSize = 0,
  concurrency = DEFAULT_CONCURRENCY,
  chunkSize = DEFAULT_CHUNK_SIZE,
  minMultiSize = MIN_MULTI_SIZE,
  axios,
  signal,
  onProgress = () => {},
}) {
  if (!url || !destPath || !axios) throw new Error('Invalid multi-thread download arguments');
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.${process.pid}.${Date.now()}.part`;
  let lastPercent = -1;
  let lastEmitAt = 0;

  const reportProgress = (transferred, total) => {
    if (!total || total <= 0) return;
    const percent = Math.max(0, Math.min(99, Math.floor((transferred / total) * 100)));
    const now = Date.now();
    if (percent !== lastPercent && (now - lastEmitAt >= 120 || percent >= 99)) {
      lastPercent = percent;
      lastEmitAt = now;
      onProgress({ percent, transferred, total });
    }
  };

  try {
    const probe = await probeRangeSupport({ url, axios, signal });
    const total = probe.total || expectedSize || 0;
    const targetUrl = probe.finalUrl || url;
    const workers = Math.max(1, Math.min(16, Math.floor(Number(concurrency) || DEFAULT_CONCURRENCY)));

    if (probe.supportsRange && total >= minMultiSize && workers > 1) {
      // Pre-allocate the temporary file so range streams can write at arbitrary offsets concurrently.
      const fd = await fs.promises.open(partPath, 'w');
      try {
        await fd.truncate(total);
      } finally {
        await fd.close();
      }

      const chunks = [];
      const effectiveChunkSize = Math.max(16 * 1024, Math.min(chunkSize, Math.ceil(total / workers)));
      for (let start = 0; start < total; start += effectiveChunkSize) {
        const end = Math.min(total - 1, start + effectiveChunkSize - 1);
        chunks.push({ index: chunks.length, start, end });
      }

      const chunkProgress = new Array(chunks.length).fill(0);
      let transferredTotal = 0;
      let nextIdx = 0;

      const workerCount = Math.min(workers, chunks.length);
      const runWorker = async () => {
        while (true) {
          if (signal?.aborted) {
            const err = new Error('Download aborted');
            err.name = 'AbortError';
            throw err;
          }
          const idx = nextIdx++;
          if (idx >= chunks.length) return;
          const chunk = chunks[idx];
          await downloadRangeChunk({
            url: targetUrl,
            partPath,
            start: chunk.start,
            end: chunk.end,
            axios,
            signal,
            onChunkBytes: (bytesForChunk) => {
              const prev = chunkProgress[idx];
              chunkProgress[idx] = bytesForChunk;
              transferredTotal += (bytesForChunk - prev);
              reportProgress(transferredTotal, total);
            },
          });
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } else {
      await downloadSingleStream({
        url: targetUrl,
        partPath,
        totalHint: total,
        axios,
        signal,
        onBytes: (transferred, streamTotal) => reportProgress(transferred, streamTotal || total),
      });
    }

    if (signal?.aborted) {
      const err = new Error('Download aborted');
      err.name = 'AbortError';
      throw err;
    }

    const stat = await fs.promises.stat(partPath);
    if (expectedSize > 0 && stat.size !== expectedSize) {
      throw new Error(`Update package size mismatch: expected ${expectedSize}, got ${stat.size}`);
    }
    if (expectedSha512) {
      const actualSha512 = await computeFileSha512(partPath);
      if (actualSha512 !== expectedSha512) {
        throw new Error('Update package SHA512 verification failed');
      }
    }

    await fs.promises.rm(destPath, { force: true }).catch(() => {});
    await fs.promises.rename(partPath, destPath);
    onProgress({ percent: 100, transferred: stat.size, total: stat.size });
    return destPath;
  } catch (err) {
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = {
  DEFAULT_CONCURRENCY,
  pickUpdateAsset,
  parseContentRangeTotal,
  computeFileSha512,
  downloadFileMultiThreaded,
  isAbortError,
};
