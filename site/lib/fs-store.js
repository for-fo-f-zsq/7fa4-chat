'use strict';

/**
 * 站点服务端共享原子文件写入与 mtime 缓存 JSON 存储（仅依赖 Node 内置模块）。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function buildTempPath(filePath) {
  const dir = path.dirname(filePath);
  const rand = Math.random().toString(36).slice(2, 8);
  return path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
}

function resolveMode(options) {
  if (typeof options === 'number') return options;
  if (options && typeof options === 'object' && options.mode !== undefined) return options.mode;
  return undefined;
}

async function atomicWrite(filePath, data, options) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = buildTempPath(filePath);
  const mode = resolveMode(options);
  try {
    await fsp.writeFile(tmp, data, mode !== undefined ? { mode } : undefined);
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function atomicWriteSync(filePath, data, options = { mode: 0o600 }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = buildTempPath(filePath);
  const mode = resolveMode(options);
  try {
    fs.writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function defaultParseItems(parsed, defaultItems) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.items)) return parsed.items;
  return [...defaultItems];
}

/**
 * 创建带 mtime 缓存与串行写入链的 JSON 存储。
 * 兼容旧签名 createJsonStore(filePath, defaultItemsArray)。
 */
function createJsonStore(filePath, optionsOrDefaults = []) {
  const isArray = Array.isArray(optionsOrDefaults);
  const opts = isArray ? { defaultItems: optionsOrDefaults } : (optionsOrDefaults || {});
  const defaultItems = Array.isArray(opts.defaultItems) ? opts.defaultItems : [];
  const parse = typeof opts.parse === 'function' ? opts.parse : (parsed) => defaultParseItems(parsed, defaultItems);
  const serialize =
    typeof opts.serialize === 'function' ? opts.serialize : (next) => JSON.stringify({ items: next }, null, 2);
  const onError =
    typeof opts.onError === 'function'
      ? opts.onError
      : (err) => console.error('[fs-store] 写入失败:', filePath, err);

  let cache = null;
  let cacheMtime = 0;
  let writeChain = Promise.resolve();

  async function readRaw() {
    let mtime = 0;
    try {
      mtime = (await fsp.stat(filePath)).mtimeMs;
    } catch {
      cache = [...defaultItems];
      cacheMtime = 0;
      return cache;
    }
    if (cache && mtime === cacheMtime) return cache;
    try {
      const text = await fsp.readFile(filePath, 'utf8');
      cache = parse(JSON.parse(text));
    } catch {
      cache = [...defaultItems];
    }
    cacheMtime = mtime;
    return cache;
  }

  async function read() {
    await writeChain;
    return readRaw();
  }

  function update(mutator) {
    const task = writeChain.then(async () => {
      const items = await readRaw();
      const next = await mutator(items);
      if (next === undefined) return { changed: false, items };
      cache = next;
      await atomicWrite(filePath, serialize(next), opts.mode);
      try {
        cacheMtime = (await fsp.stat(filePath)).mtimeMs;
      } catch {
        cacheMtime = 0;
      }
      return { changed: true, items: next };
    });
    writeChain = task.catch(onError);
    return task;
  }

  return { read, update };
}

module.exports = {
  atomicWrite,
  atomicWriteSync,
  createJsonStore
};
