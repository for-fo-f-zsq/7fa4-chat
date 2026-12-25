'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

const ZIP_MAX_FILE_BYTES = 50 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

function isSafeZipRelPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  const segs = p.split(/[\\/]+/);
  return segs.every((s) => s && s !== '.' && s !== '..');
}

// ---------- Pure-JS CRC32 & ZIP Reader / Writer ----------
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function parseZipBuffer(buf, opts = {}) {
  const maxFileBytes = opts.maxFileBytes || ZIP_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes || ZIP_MAX_TOTAL_BYTES;
  const isSafeRelPath = opts.isSafeRelPath || isSafeZipRelPath;

  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 zip 工具包');
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error('无效的 zip 工具包：缺少 EOCD');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) throw new Error('无效的 zip 工具包：目录偏移越界');

  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('无效的 zip 工具包：中央目录损坏');
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith('/')) continue;
    const rel = rawName.replace(/^\.\//, '');
    if (!isSafeRelPath(rel)) throw new Error(`zip 内包含非法路径：${rawName}`);
    if (seen.has(rel)) throw new Error(`zip 内存在重复文件：${rel}`);
    seen.add(rel);
    if (uncompSize > maxFileBytes) throw new Error(`文件过大：${rel}`);
    totalBytes += uncompSize;
    if (totalBytes > maxTotalBytes) throw new Error('zip 解压总大小超过 100MB 上限');

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`zip 条目头损坏：${rel}`);
    }
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compSize > buf.length) throw new Error(`zip 条目数据越界：${rel}`);
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = Buffer.from(compData);
    else if (method === 8) data = zlib.inflateRawSync(compData, { maxOutputLength: maxFileBytes + 1 });
    else throw new Error(`不支持的 zip 压缩方式 (${method})：${rel}`);

    if (data.length > maxFileBytes) throw new Error(`文件实际大小超限：${rel}`);
    if (crc32Buf(data) !== expectedCrc) throw new Error(`zip CRC32 校验失败：${rel}`);
    files.push({
      path: rel,
      data,
      size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex')
    });
  }
  return files;
}

function createZipBuffer(entries) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name).replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32Buf(raw);
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

module.exports = {
  ZIP_MAX_FILE_BYTES,
  ZIP_MAX_TOTAL_BYTES,
  isSafeZipRelPath,
  crc32Buf,
  parseZipBuffer,
  createZipBuffer,
};
