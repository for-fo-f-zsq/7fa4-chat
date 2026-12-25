'use strict';

/**
 * 站点服务端共享 HTTP 辅助函数（仅依赖 Node 内置模块）。
 */

const SEC_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
});

function sendJson(res, status, payload, extraHeaders) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...(extraHeaders || {})
  });
  res.end(body);
}

function sendText(res, status, text, contentType, extraHeaders) {
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    ...SEC_HEADERS,
    ...(extraHeaders || {})
  });
  res.end(body);
}

function readBodyBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        // 排空后续请求体而不是直接 destroy，确保 HTTP 413/400 JSON 能正常写回客户端
        req.resume();
        reject(Object.assign(new Error('body_too_large'), { code: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
  });
}

async function readBody(req, limit) {
  const buf = await readBodyBuffer(req, limit);
  return buf.toString('utf8');
}

async function readJson(req, limit = 64 * 1024) {
  const text = (await readBody(req, limit)).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    throw Object.assign(new Error('bad_json'), { code: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req && req.headers ? req.headers.cookie : '';
  if (!raw) return out;
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function rewriteAssetPrefix(html, pathname) {
  const slashes = (String(pathname || '/').slice(1).match(/\//g) || []).length;
  const targetPrefix = slashes > 0 ? '../'.repeat(slashes) : './';
  return html.replace(
    /((?:href|src)=["'])(?:\.\.\/|\.\/)+(?=(?:assets\/|style\.css|app\.js|favicon\.ico))/g,
    `$1${targetPrefix}`
  );
}

module.exports = {
  SEC_HEADERS,
  sendJson,
  sendText,
  readBodyBuffer,
  readBody,
  readJson,
  parseCookies,
  rewriteAssetPrefix
};
