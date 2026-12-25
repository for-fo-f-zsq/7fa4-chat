'use strict';

/**
 * 工具商店开发者令牌签发/校验与管理操作审计辅助。
 */

const fsp = require('fs').promises;
const crypto = require('crypto');
const adminAuth = require('../admin-auth');
const { sendJson, readJson, parseCookies } = require('../lib/http');
const { OFFICIAL_AUTHOR_ID } = require('./package');

function createDevAuth({ dataDir, secretFile, maxJsonBytes = 1024 * 1024 }) {
  async function getSecret() {
    try {
      return (await fsp.readFile(secretFile, 'utf8')).trim();
    } catch {
      const secret = crypto.randomBytes(32).toString('hex');
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.writeFile(secretFile, secret, { mode: 0o600 });
      return secret;
    }
  }

  async function signDevPayload(payloadObj) {
    const secret = await getSecret();
    const b64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const mac = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
    return `${b64}.${mac}`;
  }

  async function verifyDevToken(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.lastIndexOf('.');
    if (dot > 0) {
      const b64 = token.slice(0, dot);
      const mac = token.slice(dot + 1);
      const secret = await getSecret();
      const expected = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
      const a = Buffer.from(mac);
      const b = Buffer.from(expected);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        try {
          const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
          const uid = Number(parsed.uid);
          if (Number.isInteger(uid) && uid > 0 && (!parsed.exp || parsed.exp > Date.now())) {
            return { uid, name: String(parsed.name || `UID ${uid}`) };
          }
        } catch {
          return null;
        }
      }
    }
    if (process.env.TOOLS_ALLOW_DEV_TOKEN !== '0') {
      const m = /^(?:uid:)?(\d+)(?::(.+))?$/i.exec(token.trim());
      if (m) {
        const uid = Number(m[1]);
        if (Number.isInteger(uid) && uid > 0) {
          return { uid, name: m[2] ? m[2].trim() : uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}` };
        }
      }
    }
    return null;
  }

  async function resolveDeveloper(req) {
    const devTokenHeader = req.headers['x-dev-token'];
    if (devTokenHeader) {
      const dev = await verifyDevToken(String(devTokenHeader));
      if (dev) return dev;
    }

    const auth = String(req.headers.authorization || '');
    if (auth.toLowerCase().startsWith('bearer ')) {
      const dev = await verifyDevToken(auth.slice(7).trim());
      if (dev) return dev;
    }

    const cookies = parseCookies(req);
    const cookieToken = cookies['7fa4_dev_token'] || cookies['oj_session'];
    if (cookieToken) {
      const dev = await verifyDevToken(cookieToken);
      if (dev) return dev;
    }

    if (process.env.TOOLS_ALLOW_DEV_TOKEN !== '0' || process.env.TOOLS_TRUST_OJ_HEADERS === '1') {
      const rawUid = req.headers['x-oj-uid'];
      if (rawUid !== undefined) {
        const uid = Number(rawUid);
        if (Number.isInteger(uid) && uid > 0) {
          let name = String(req.headers['x-oj-username'] || '').trim();
          try {
            if (name) name = decodeURIComponent(name);
          } catch {
            /* keep raw */
          }
          return { uid, name: name || (uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}`) };
        }
      }
    }

    return null;
  }

  async function handleDevToken(req, res) {
    if (process.env.TOOLS_ALLOW_DEV_TOKEN === '0') {
      sendJson(res, 403, { ok: false, error: 'disabled' });
      return;
    }
    let body;
    try {
      body = await readJson(req, maxJsonBytes);
    } catch (e) {
      sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
      return;
    }
    const uid = Number(body.uid);
    if (!Number.isInteger(uid) || uid <= 0) {
      sendJson(res, 400, { ok: false, error: 'invalid_uid', message: '请提供合法的数字 OJ UID' });
      return;
    }
    const name =
      String(body.username || body.name || '').trim() ||
      (uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}`);
    const token = await signDevPayload({ uid, name, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 });
    sendJson(res, 200, { ok: true, uid, name, token });
  }

  /** 工具审核写操作的统一审计（由 handle() 注入 req.adminUser，best-effort 不阻塞响应）。 */
  function auditAdmin(req, action, target, detail) {
    const actor = req && req.adminUser;
    if (!actor) return Promise.resolve();
    return adminAuth.appendAudit({
      uid: actor.uid,
      level: actor.level,
      action,
      target,
      detail: detail || {}
    });
  }

  return {
    getSecret,
    signDevPayload,
    verifyDevToken,
    resolveDeveloper,
    handleDevToken,
    auditAdmin
  };
}

module.exports = { createDevAuth };
