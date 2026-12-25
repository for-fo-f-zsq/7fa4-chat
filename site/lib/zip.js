'use strict';

/**
 * 纯 JS ZIP 读写工具（仅依赖 Node 内置 zlib 模块）。
 */

const zlib = require('zlib');

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 120 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sanitizeZipEntryPath(rawName) {
  const name = String(rawName || '');
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/')) {
    return null;
  }
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return null;
  return parts.filter(Boolean).join('/');
}

function parseZip(buf, options = {}) {
  const maxEntries = options.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxUncompressedBytes = options.maxUncompressedBytes || DEFAULT_MAX_UNCOMPRESSED_BYTES;

  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw Object.assign(new Error('无效的 ZIP 文件'), { code: 400 });
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw Object.assign(new Error('ZIP 文件缺少中央目录结束标记'), { code: 400 });
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries) {
    throw Object.assign(new Error(`ZIP 文件条目过多（上限 ${maxEntries}）`), { code: 400 });
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw Object.assign(new Error('ZIP 中央目录损坏'), { code: 400 });
  }

  const entries = new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw Object.assign(new Error('ZIP 中央目录头损坏'), { code: 400 });
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lfhOffset = buf.readUInt32LE(pos + 42);

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;

    const cleanName = sanitizeZipEntryPath(rawName);
    if (!cleanName) {
      throw Object.assign(new Error(`ZIP 包含非法路径: ${rawName}`), { code: 400 });
    }

    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw Object.assign(new Error('ZIP 本地文件头损坏'), { code: 400 });
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compressedSize > buf.length) {
      throw Object.assign(new Error('ZIP 数据区越界'), { code: 400 });
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxUncompressedBytes) {
      throw Object.assign(new Error('ZIP 解压后体积超出上限'), { code: 413 });
    }

    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    let content;
    if (method === 0) {
      content = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(compressed);
      } catch {
        throw Object.assign(new Error(`ZIP 条目解压失败: ${cleanName}`), { code: 400 });
      }
    } else {
      throw Object.assign(new Error(`不支持的 ZIP 压缩方式 (${method}): ${cleanName}`), { code: 400 });
    }
    entries.set(cleanName, content);
  }

  return entries;
}

function buildZip(entriesMap) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [relPath, rawBuf] of entriesMap.entries()) {
    const content = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    const nameBuf = Buffer.from(relPath, 'utf8');
    const crc = crc32(content);
    const deflated = zlib.deflateRawSync(content);
    const useDeflate = deflated.length < content.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : content;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(content.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entriesMap.size, 8);
  eocd.writeUInt16LE(entriesMap.size, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

module.exports = {
  crc32,
  sanitizeZipEntryPath,
  parseZip,
  buildZip
};
