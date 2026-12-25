'use strict';

const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');

const RETRYABLE_FS_CODES = new Set(['EIO', 'EBUSY', 'EPERM', 'ENOTEMPTY']);

async function retryFs(op, { retries = 5, baseDelayMs = 60 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (!RETRYABLE_FS_CODES.has(code) || attempt === retries) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 30);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function mkdirWithRetry(dir) {
  return retryFs(() => fs.mkdir(dir, { recursive: true }));
}

function rmWithRetry(target, opts = { recursive: true, force: true }) {
  return retryFs(() => fs.rm(target, opts));
}

function renameWithRetry(src, dest) {
  return retryFs(() => fs.rename(src, dest));
}

async function writeFileSynced(dest, data) {
  return retryFs(async () => {
    const fh = await fs.open(dest, 'w');
    try {
      if (Buffer.isBuffer(data)) {
        let offset = 0;
        while (offset < data.length) {
          const { bytesWritten } = await fh.write(data, offset, data.length - offset);
          if (bytesWritten <= 0) break;
          offset += bytesWritten;
        }
      } else {
        await fh.writeFile(data, 'utf8');
      }
      await fh.sync();
    } finally {
      await fh.close().catch(() => {});
    }
  });
}

async function writeFileAtomic(file, data) {
  await mkdirWithRetry(path.dirname(file));
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${rand}`;
  await writeFileSynced(tmp, data);
  try {
    await renameWithRetry(tmp, file);
  } catch (e) {
    await rmWithRetry(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function writeFileAtomicSync(file, data) {
  const dir = path.dirname(file);
  const tmpPath = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fsSync.mkdirSync(dir, { recursive: true });
  if (Buffer.isBuffer(data)) {
    fsSync.writeFileSync(tmpPath, data);
  } else {
    fsSync.writeFileSync(tmpPath, data, 'utf8');
  }
  try {
    fsSync.renameSync(tmpPath, file);
  } catch (err) {
    try { fsSync.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

module.exports = {
  RETRYABLE_FS_CODES,
  retryFs,
  mkdirWithRetry,
  rmWithRetry,
  renameWithRetry,
  writeFileSynced,
  writeFileAtomic,
  writeFileAtomicSync,
};
