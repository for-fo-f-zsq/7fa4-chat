'use strict';

const fsCb = require('fs');
const os = require('os');
const path = require('path');
const { isPrivateTargetUrl } = require('../lib/net-guard');

// 上次成功的端口记在 userData 里复用：页面 origin 含端口，端口一变 localStorage / OJ cookie 就清零
const PORT_BAND_START = 20000;
const PORT_BAND_SIZE = 20;
const IMAGE_PROXY_MAX_BYTES = 16 * 1024 * 1024;
const IMAGE_PROXY_TIMEOUT_MS = 20000;

function createProxyServer({
  app,
  express,
  session,
  net,
  getCurrentApiUrl,
  resolveProxyTargetBase,
  getDevOriginPort,
  mainDir,
  mountProxyRoutes,
}) {
  // 端口握手文件：主进程写实际端口，electron.vite.config.js 的 dev 转发每次请求读它跟随
  const DEV_PORT_FILE = path.join(os.tmpdir(), '7fa4-chat-dev-port');
  let serverStarted = false;
  let serverInstance = null;
  // 本地代理服务器实际监听端口：不再固定 1145，由「上次用过的端口 → 端口区间 → 系统分配」依次决定
  let serverPort = 0;

  function writeDevPortFile(port) {
    if (app.isPackaged) return;
    try {
      if (port > 0) fsCb.writeFileSync(DEV_PORT_FILE, String(port));
      else fsCb.rmSync(DEV_PORT_FILE, { force: true });
    } catch { /* 握手文件写失败只影响 dev 转发，不影响启动 */ }
  }

  function portRecordFile() {
    return path.join(app.getPath('userData'), 'local-port');
  }

  function readRememberedPort() {
    try {
      const p = Number(fsCb.readFileSync(portRecordFile(), 'utf8').trim());
      return (Number.isInteger(p) && p >= 1024 && p < 65536) ? p : 0;
    } catch {
      return 0;
    }
  }

  function rememberPort(port) {
    try {
      fsCb.writeFileSync(portRecordFile(), String(port));
    } catch { /* 记不住就下次重新挑，不影响启动 */ }
  }

  function portCandidates() {
    const list = [];
    const remembered = readRememberedPort();
    if (remembered) list.push(remembered);
    for (let i = 0; i < PORT_BAND_SIZE; i++) list.push(PORT_BAND_START + i);
    list.push(0); // 兜底：系统分配空闲端口
    return list;
  }

  function mountImageProxy(serverApp) {
    serverApp.get('/image-proxy', async (req, res) => {
      const raw = typeof req.query.url === 'string' ? req.query.url : '';
      if (!raw) return res.status(400).type('text/plain').send('missing url');
      let target;
      try {
        target = new URL(raw);
      } catch {
        return res.status(400).type('text/plain').send('bad url');
      }
      if ((target.protocol !== 'http:' && target.protocol !== 'https:') || await isPrivateTargetUrl(target)) {
        return res.status(403).type('text/plain').send('forbidden target');
      }
      try {
        const headers = { Accept: 'image/*,*/*;q=0.8' };
        if (session.defaultSession) {
          const cookies = await session.defaultSession.cookies.get({ url: target.href }).catch(() => []);
          if (cookies && cookies.length > 0) {
            headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
          }
        }
        const upstream = await net.fetch(target.href, {
          headers,
          signal: AbortSignal.timeout(IMAGE_PROXY_TIMEOUT_MS),
        });
        const cl = Number(upstream.headers.get('content-length') || 0);
        if (cl > IMAGE_PROXY_MAX_BYTES) {
          return res.status(413).type('text/plain').send('image too large');
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > IMAGE_PROXY_MAX_BYTES) {
          return res.status(413).type('text/plain').send('image too large');
        }
        res.status(upstream.status);
        for (const h of ['content-type', 'cache-control', 'etag', 'last-modified']) {
          const v = upstream.headers.get(h);
          if (v) res.setHeader(h, v);
        }
        res.setHeader('content-length', String(buf.length));
        return res.send(buf);
      } catch {
        return res.status(502).type('text/plain').send('upstream error');
      }
    });
  }

  function startServer(preferPort) {
    // 返回 Promise<实际端口>（0=失败）；preferPort 用于重启时原地重绑旧端口（页面 origin 已固定）
    return new Promise((resolve) => {
      if (serverStarted) return resolve(serverPort);
      const serverApp = express();

      // 仅放行本机页面/dev server 请求（防 CSRF 借道、DNS rebinding）；端口运行时确定，白名单须在请求时算
      const loopbackHit = (h, port) => port > 0 && (h === `localhost:${port}` || h === `127.0.0.1:${port}` || h === `[::1]:${port}`);
      const isAllowedHost = (host) => {
        if (!host) return false;
        const h = host.toLowerCase();
        if (loopbackHit(h, serverPort)) return true;
        return loopbackHit(h, Number(getDevOriginPort()) || 0);
      };
      serverApp.use((req, res, next) => {
        const host = (req.headers.host || '').toLowerCase();
        if (!isAllowedHost(host)) return res.status(403).end('Forbidden');
        const origin = req.headers.origin;
        if (origin) {
          let originOk = false;
          try { originOk = isAllowedHost(new URL(origin).host); } catch {}
          if (!originOk) return res.status(403).end('Forbidden');
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return res.status(403).end('Forbidden');
        }
        next();
      });

      const proxyTargetBase = resolveProxyTargetBase(getCurrentApiUrl());
      if (typeof mountProxyRoutes === 'function') {
        mountProxyRoutes(serverApp, proxyTargetBase);
      }
      mountImageProxy(serverApp);

      const rendererDir = app.isPackaged ? path.join(mainDir, '../renderer') : null;
      if (rendererDir) {
        serverApp.use(express.static(rendererDir));
        serverApp.get('/{*splat}', (req, res) => {
          res.sendFile(path.join(rendererDir, 'index.html'));
        });
      }

      const prefer = (Number.isInteger(preferPort) && preferPort > 0) ? preferPort : 0;
      const candidates = prefer ? [prefer, 0] : portCandidates();
      let settled = false;
      const giveUp = () => {
        serverStarted = false;
        serverInstance = null;
        serverPort = 0;
        writeDevPortFile(0);
        if (!settled) { settled = true; resolve(0); }
      };
      const tryListen = (i) => {
        if (i >= candidates.length) return giveUp();
        const want = candidates[i];
        const inst = serverApp.listen(want);
        inst.once('listening', () => {
          serverStarted = true;
          serverInstance = inst;
          serverPort = inst.address().port;
          console.log('Server started on port', serverPort);
          rememberPort(serverPort);
          writeDevPortFile(serverPort);
          inst.on('error', (err) => console.error('Server error:', err));
          if (!settled) { settled = true; resolve(serverPort); }
        });
        inst.once('error', (err) => {
          console.error('[Server] 端口 ' + want + ' 不可用，尝试下一个:', (err && err.code) || (err && err.message));
          inst.close(() => {});
          tryListen(i + 1);
        });
      };
      tryListen(0);
    });
  }

  function stopServer() {
    // 等端口真正释放后再重启（避免重绑 EADDRINUSE）；刻意不清空 serverPort，重启方要用
    return new Promise((resolve) => {
      if (!serverStarted || !serverInstance) return resolve();
      const inst = serverInstance;
      serverInstance = null;
      serverStarted = false;
      inst.close(() => resolve());
    });
  }

  return {
    startServer,
    stopServer,
    getServerPort: () => serverPort,
    writeDevPortFile,
  };
}

module.exports = {
  PORT_BAND_START,
  PORT_BAND_SIZE,
  createProxyServer,
};
