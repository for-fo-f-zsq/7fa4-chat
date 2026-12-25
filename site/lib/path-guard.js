'use strict';

/**
 * 路径穿越防护工具（仅依赖 Node 内置 path 模块）。
 */

const path = require('path');

function safeJoin(baseDir, relPath) {
  const normalized = path.normalize(String(relPath || '')).replace(/^([/\\])+/, '');
  const baseResolved = path.resolve(baseDir);
  const abs = path.resolve(baseResolved, normalized);
  if (!abs.startsWith(baseResolved + path.sep) && abs !== baseResolved) return null;
  return abs;
}

function safeStaticPath(urlPath, baseDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded === '/' ? '/index.html' : decoded;
  const abs = path.normalize(path.join(baseDir, rel));
  if (!abs.startsWith(baseDir + path.sep) && abs !== baseDir) return null;
  return abs;
}

module.exports = {
  safeJoin,
  safeStaticPath
};
