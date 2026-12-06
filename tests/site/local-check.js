#!/usr/bin/env node
/**
 * site 本地联调自检：mock GitLab + mock 7FA4 OJ + 真实站点服务（feedback / tools-store / admin API）
 *
 * 覆盖：
 *  1. 官网静态页、下载清单、CHANGELOG、赞助、捐赠码、/dl 流式下载（含 Range）
 *  2. 反馈页 / 管理控制台页面与构建产物引用
 *  3. 反馈提交（含截图）→ OJ 身份鉴权 → 列表 / 状态流转 / 删除 / 个人备忘录（按 uid 隔离）
 *  4. 管理 API：身份、概览、管理员名单（dev 专属）、审计日志、公告、备忘录
 *  5. 工具商店：开发令牌 → 提交待审 → 审核通过 / 下架 / 恢复 / 驳回 / 删除 + 后台审计
 *  6. 赞助名单 / 赞赏码：后台增删改查、公开只读接口、图片校验与原子写
 *  7. 异常兜底：OJ 不可达时管理接口返回 503，不崩服务
 *
 * 运行：npm run site:test
 */
'use strict';

const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MOCK_PORT = Number(process.env.MOCK_PORT || 19081);
const OJ_PORT = Number(process.env.OJ_PORT || 19082);
const SITE_PORT = Number(process.env.SITE_PORT || 15300);
const SITE_PORT_ALT = Number(process.env.SITE_PORT_ALT || SITE_PORT + 1);
const DEAD_OJ_PORT = Number(process.env.DEAD_OJ_PORT || 19998);

const VERSION = '3.8.0';
const PACKAGE_BYTES = Buffer.alloc(64 * 1024, 0x37);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

const FILES = [
  [`7FA4-Chat-${VERSION}-x64.exe`, 41_000_001],
  [`7FA4-Chat-${VERSION}-arm64.exe`, 41_500_002],
  [`7FA4-Chat-${VERSION}-x64.zip`, 43_000_003],
  [`7FA4-Chat-${VERSION}-arm64.zip`, 43_500_004],
  [`7FA4-Chat-${VERSION}-x64.dmg`, 39_000_005],
  [`7FA4-Chat-${VERSION}-arm64.dmg`, 39_500_006],
  [`7FA4-Chat-${VERSION}-x86_64.AppImage`, 47_000_007],
  [`7FA4-Chat-${VERSION}-arm64.AppImage`, 47_500_008],
  [`7FA4-Chat-${VERSION}-amd64.deb`, 33_000_009],
  [`7FA4-Chat-${VERSION}-arm64.deb`, 33_500_010],
  [`7FA4-Chat-${VERSION}-android.apk`, 9_000_011]
];

const CHANGELOG_MD = [
  '# v3.8.0',
  '',
  '- 修复自检环境下的若干问题',
  '',
  '# v3.7.0',
  '',
  '- 历史版本',
  ''
].join('\n');

/* ------------------------------------------------------------ 断言与工具 */

const checks = [];
function check(name, ok, extra) {
  checks.push({ name, ok: !!ok, extra });
  if (!ok) console.log(`  FAIL  ${name}${extra === undefined ? '' : `  -> ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(port, method, pathname, headers = {}, body = null, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload) reqHeaders['Content-Length'] = payload.length;
    const req = http.request(
      { host: '127.0.0.1', port, method, path: pathname, headers: reqHeaders, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (e) {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, text, json });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

const get = (pathname, headers, port = SITE_PORT) => request(port, 'GET', pathname, headers);
const getJson = async (pathname, headers, port = SITE_PORT) => (await get(pathname, headers, port)).json || {};
const postJson = (pathname, body, headers = {}, port = SITE_PORT) =>
  request(port, 'POST', pathname, { 'Content-Type': 'application/json', ...headers }, body);
const putJson = (pathname, body, headers = {}, port = SITE_PORT) =>
  request(port, 'PUT', pathname, { 'Content-Type': 'application/json', ...headers }, body);
const del = (pathname, headers = {}, port = SITE_PORT) => request(port, 'DELETE', pathname, headers);

async function waitFor(port, pathname, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await request(port, 'GET', pathname, {}, null, 2000);
      if (r.status >= 200 && r.status < 500) return true;
    } catch (e) {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return false;
}

/* ------------------------------------------------------------ mock GitLab */

function createMockGitLab() {
  return http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (e) {
      res.writeHead(400);
      res.end();
      return;
    }

    const sendJson = (status, payload) => {
      const body = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
      res.end(body);
    };
    const sendText = (status, text, type = 'text/plain; charset=utf-8') => {
      const body = Buffer.from(text);
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length });
      res.end(body);
    };
    const sendBuffer = (buf, type = 'application/octet-stream') => {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length });
      res.end(buf);
    };

    // 包列表
    if (pathname === '/api/v4/projects/886/packages') {
      sendJson(200, [{ id: 183, name: '7FA4-Chat', version: VERSION }]);
      return;
    }
    // 包内文件列表
    if (pathname === '/api/v4/projects/886/packages/183/package_files') {
      sendJson(
        200,
        FILES.map(([name, size], i) => ({ file_name: name, size, file_sha256: String(i + 1).repeat(24) }))
      );
      return;
    }
    // generic 仓库（latest.json / CHANGELOG / 包体）
    const generic = /^\/api\/v4\/projects\/886\/packages\/generic\/7FA4-Chat\/([^/]+)\/(.+)$/.exec(pathname);
    if (generic) {
      const file = decodeURIComponent(generic[2]);
      if (file === 'latest.json') {
        sendJson(200, { version: VERSION, releaseDate: '2026-01-15T00:00:00.000Z' });
        return;
      }
      if (file === 'latest.yml') {
        sendText(200, `version: ${VERSION}\nreleaseDate: 2026-01-15T00:00:00.000Z\n`);
        return;
      }
      if (file === 'CHANGELOG') {
        sendText(200, CHANGELOG_MD, 'text/markdown; charset=utf-8');
        return;
      }
      // 包体：支持 Range，模拟 GitLab generic 转发
      const range = req.headers.range;
      const m = /bytes=(\d+)-(\d+)/.exec(String(range || ''));
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), PACKAGE_BYTES.length - 1);
        const slice = PACKAGE_BYTES.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': slice.length,
          'Content-Range': `bytes ${start}-${end}/${PACKAGE_BYTES.length}`
        });
        res.end(slice);
        return;
      }
      sendBuffer(PACKAGE_BYTES);
      return;
    }
    // 仓库原始文件
    if (pathname === '/api/v4/projects/886/repository/files/resources%2Fbrand%2Fsponsors.json/raw') {
      sendJson(200, {
        list: [
          { name: 'ACME', url: 'https://acme.example', note: '自检赞助商' },
          { name: 'Beta', url: 'https://beta.example', note: '自检赞助商 2' }
        ]
      });
      return;
    }
    if (pathname === '/api/v4/projects/886/repository/files/resources%2Fbrand%2Fdonate-qr.jpg/raw') {
      sendBuffer(JPEG_BYTES, 'image/jpeg');
      return;
    }

    sendText(404, 'Not Found');
  });
}

/* ---------------------------------------------------------------- mock OJ */

const OJ_USERS = {
  1: { id: 1, nickname: '自检管理员' },
  42: { id: 42, nickname: '后加管理员' },
  991: { id: 991, nickname: '自检开发者' }
};

function createMockOJ() {
  return http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (e) {
      res.writeHead(400);
      res.end();
      return;
    }
    const sendJson = (status, payload) => {
      const body = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
      res.end(body);
    };
    if (pathname !== '/chat/info' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      sendJson(404, { success: false, message: 'not_found' });
      return;
    }
    const cookie = String(req.headers.cookie || '');
    const m = /(?:^|;\s*)uid=(\d+)/.exec(cookie);
    const uid = m ? Number(m[1]) : 0;
    const user = OJ_USERS[uid];
    if (!user) {
      sendJson(401, { success: false, message: '未登录' });
      return;
    }
    sendJson(200, { success: true, user: { ...user, uid: `u${user.id}` } });
  });
}

/* --------------------------------------------------------------- 站点进程 */

function spawnSite(port, extraEnv) {
  const env = { ...process.env, ...extraEnv, PORT: String(port), HOST: '127.0.0.1' };
  delete env.FEEDBACK_ADMIN_PASSWORD; // 口令鉴权已下线
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'site', 'server.js')], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.stdout.write(`[site:${port}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[site:${port}!] ${d}`));
  return child;
}

/* ------------------------------------------------------------------- 主流程 */

async function main() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), '7fa4-site-check-'));
  const FEEDBACK_DIR = path.join(tmpRoot, 'feedback');
  const TOOLS_DIR = path.join(tmpRoot, 'tools');
  const ADMIN_DIR = path.join(tmpRoot, 'admin');
  const SITE_DIR = path.join(tmpRoot, 'site-data');
  const repoSponsors = JSON.parse(
    await fsp.readFile(path.join(REPO_ROOT, 'resources', 'brand', 'sponsors.json'), 'utf8')
  );

  const mockGitLab = createMockGitLab();
  const mockOJ = createMockOJ();
  const servers = [];

  let site = null;
  let siteAlt = null;

  try {
    await new Promise((resolve) => mockGitLab.listen(MOCK_PORT, '127.0.0.1', resolve));
    await new Promise((resolve) => mockOJ.listen(OJ_PORT, '127.0.0.1', resolve));
    servers.push(mockGitLab, mockOJ);

    // 在测试进程里也把工具商店数据目录指向临时目录，避免 require 时污染仓库数据
    process.env.TOOLS_DATA_DIR = TOOLS_DIR;
    const { buildZip } = require(path.join(REPO_ROOT, 'site', 'tools-store.js'));

    site = spawnSite(SITE_PORT, {
      GITLAB_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      FEEDBACK_DIR,
      TOOLS_DATA_DIR: TOOLS_DIR,
      ADMIN_DATA_DIR: ADMIN_DIR,
      SITE_DATA_DIR: SITE_DIR,
      OJ_BASE_URL: `http://127.0.0.1:${OJ_PORT}`
    });

    const up = await waitFor(SITE_PORT, '/healthz');
    check('站点服务启动并响应 /healthz', up);
    if (!up) throw new Error('站点服务未在预期时间内启动，请检查端口占用或启动日志');

    const asUser = (uid) => ({ Cookie: `uid=${uid}` });

    /* ---------------- 1. 官网静态与 API ---------------- */

    const home = await get('/');
    check('首页 200 且包含站点标题', home.status === 200 && home.text.includes('7FA4 Chat'), home.status);
    const style = await get('/style.css');
    check('首页样式 200', style.status === 200 && String(style.headers['content-type'] || '').includes('text/css'));
    const appjs = await get('/app.js');
    check('首页脚本 200', appjs.status === 200 && String(appjs.headers['content-type'] || '').includes('javascript'));
    const health = await get('/healthz');
    check('/healthz 返回 ok', health.status === 200 && health.text.trim() === 'ok', health.text);

    const status = await get('/api/status');
    check(
      '/api/status 返回 ok 与版本号',
      status.status === 200 && status.json?.ok === true && typeof status.json?.version === 'string',
      status.status
    );

    const downloads = await get('/api/downloads');
    const dl = downloads.json || {};
    const platforms = new Set((dl.items || []).map((it) => it.platform));
    check(
      '/api/downloads 聚合 11 个推荐包（含 4 平台与 sha256）',
      downloads.status === 200 &&
        dl.version === VERSION &&
        Array.isArray(dl.items) &&
        dl.items.length === 11 &&
        ['windows', 'macos', 'linux', 'android'].every((p) => platforms.has(p)) &&
        dl.items.every((it) => it.size > 0 && typeof it.sha256 === 'string' && String(it.url).startsWith('dl/')),
      { status: downloads.status, version: dl.version, count: (dl.items || []).length, platforms: [...platforms] }
    );

    const changelog = await get('/api/changelog');
    check(
      '/api/changelog 返回 Markdown 且非空',
      changelog.status === 200 &&
        String(changelog.headers['content-type'] || '').includes('markdown') &&
        changelog.text.includes('# '),
      { status: changelog.status, type: changelog.headers['content-type'] }
    );

    const sponsors = await get('/api/sponsors');
    check(
      '/api/sponsors 公开只读，未维护时回退仓库内置赞助名单',
      sponsors.status === 200 &&
        sponsors.json?.success === true &&
        Array.isArray(sponsors.json.list) &&
        sponsors.json.list.length === repoSponsors.list.length &&
        sponsors.json.list.every((it) => typeof it.name === 'string' && typeof it.amount === 'string') &&
        String(sponsors.headers['cache-control'] || '').includes('no-cache'),
      { status: sponsors.status, count: sponsors.json?.list?.length, repo: repoSponsors.list.length }
    );

    const qr = await get('/api/donate-qr');
    check(
      '/api/donate-qr 回退仓库内置 JPEG 且禁止缓存',
      qr.status === 200 &&
        String(qr.headers['content-type'] || '').includes('image/jpeg') &&
        qr.body.length > 0 &&
        String(qr.headers['cache-control'] || '').includes('no-cache'),
      { status: qr.status, type: qr.headers['content-type'], bytes: qr.body.length }
    );

    const primary = (dl.items || []).find((it) => it.primary) || (dl.items || [])[0];
    const dlFull = await get(`/dl/${encodeURIComponent(primary.file)}`);
    check(
      '/dl 全量下载 200 且带 attachment 头',
      dlFull.status === 200 &&
        String(dlFull.headers['content-disposition'] || '').includes(primary.file) &&
        dlFull.body.length === PACKAGE_BYTES.length,
      { status: dlFull.status, length: dlFull.body.length }
    );

    const dlRange = await get(`/dl/${encodeURIComponent(primary.file)}`, { Range: 'bytes=0-99' });
    check(
      '/dl 支持 Range（206 + 100 字节）',
      dlRange.status === 206 && dlRange.body.length === 100 && String(dlRange.headers['content-range'] || '').includes('bytes'),
      { status: dlRange.status, length: dlRange.body.length }
    );

    const dlBad = await get('/dl/evil.sh');
    check('/dl 拒绝非法文件名', dlBad.status === 400, dlBad.status);

    const traversal = await get('/..%2Fpackage.json');
    check('静态资源目录穿越被拒绝', traversal.status === 404, traversal.status);

    /* ---------------- 2. 页面与构建产物 ---------------- */

    const feedbackPage = await get('/feedback/');
    check(
      '/feedback/ 页面 200 且包含「意见反馈」',
      feedbackPage.status === 200 && feedbackPage.text.includes('意见反馈'),
      feedbackPage.status
    );
    const fbChunkSrc = /src="([^"]*site-feedback-[^"]+\.js)"/.exec(feedbackPage.text);
    const fbChunk = fbChunkSrc ? await get(new URL(fbChunkSrc[1], `http://127.0.0.1:${SITE_PORT}/feedback/`).pathname) : null;
    check(
      '反馈页构建 chunk 可访问',
      !!fbChunk && fbChunk.status === 200 && String(fbChunk.headers['content-type'] || '').includes('javascript'),
      fbChunk && fbChunk.status
    );

    const adminPage = await get('/admin');
    const adminChunkSrc = /src="([^"]*site-admin-[^"]+\.js)"/.exec(adminPage.text);
    check(
      '/admin 页面 200 且引用管理控制台构建产物',
      adminPage.status === 200 && !!adminChunkSrc && adminPage.text.includes('<div id="root">'),
      adminPage.status
    );
    const adminChunk = adminChunkSrc
      ? await get(new URL(adminChunkSrc[1], `http://127.0.0.1:${SITE_PORT}/admin`).pathname)
      : null;
    const adminChunkText = adminChunk ? adminChunk.text : '';
    const NAV_LABELS = ['概览', '反馈管理', '工具审核', '赞助与赞赏', '审计日志', '管理员管理', '公告与备忘录'];
    check(
      '管理控制台包含全部导航文案（概览/反馈/工具/赞助/审计/管理员/公告）',
      adminChunk?.status === 200 && NAV_LABELS.every((label) => adminChunkText.includes(label)),
      NAV_LABELS.filter((label) => !adminChunkText.includes(label))
    );
    check(
      '管理控制台携带 OJ 未登录提示文案（无口令登录 UI）',
      adminChunkText.includes('未检测到 7FA4 OJ 登录态') && !adminChunkText.includes('管理员口令'),
      adminChunkText.includes('未检测到 7FA4 OJ 登录态')
    );

    const adminSlash = await get('/admin/');
    check('/admin/ 尾斜杠同样 200', adminSlash.status === 200 && adminSlash.text.includes('<div id="root">'), adminSlash.status);

    const notFound = await get('/definitely-not-a-page');
    check('未知页面返回 404 HTML', notFound.status === 404 && String(notFound.headers['content-type'] || '').includes('text/html'), notFound.status);

    const webRedirect = await get('/web?from=check');
    check(
      '/web 相对 308 跳转到 web/ 并保留查询串',
      webRedirect.status === 308 && String(webRedirect.headers.location || '') === 'web/?from=check',
      { status: webRedirect.status, location: webRedirect.headers.location }
    );

    const toolsRedirect = await get('/tools');
    check('/tools 302 到官网工具页', toolsRedirect.status === 302, toolsRedirect.status);

    const corsOptions = await request(SITE_PORT, 'OPTIONS', '/api/feedback', {
      Origin: 'http://localhost:1420',
      'Access-Control-Request-Method': 'POST'
    });
    check(
      '反馈提交口保留跨源 CORS 预检',
      corsOptions.status === 204 && corsOptions.headers['access-control-allow-origin'] === '*',
      corsOptions.status
    );

    /* ---------------- 3. 反馈提交与 OJ 身份鉴权 ---------------- */

    const shot = { type: 'image/png', data: `data:image/png;base64,${PNG_BYTES.toString('base64')}`, name: 'shot.png' };
    const sub1 = await postJson('/api/feedback', {
      content: '自检反馈 A：列表与截图',
      platform: 'windows',
      contact: 'check@example.com',
      version: VERSION,
      page: '/',
      screenshots: [shot]
    });
    check('公开反馈提交成功（含截图）', sub1.status === 200 && sub1.json?.ok === true && typeof sub1.json.id === 'string', sub1.status);
    const itemA = sub1.json?.id;

    const sub2 = await postJson('/api/feedback', {
      content: '自检反馈 B：状态流转与删除',
      platform: 'web',
      contact: ''
    });
    check('公开反馈提交成功（无截图）', sub2.status === 200 && sub2.json?.ok === true, sub2.status);
    const itemB = sub2.json?.id;

    const tooLong = await postJson('/api/feedback', { content: 'x'.repeat(4001) });
    check('反馈内容超长被拒绝（400）', tooLong.status === 400, tooLong.status);

    const noCookieMe = await getJson('/api/admin/me');
    check(
      '未携带 OJ Cookie 时 /api/admin/me 返回 401 UNAUTHORIZED',
      noCookieMe.success === false && noCookieMe.error?.code === 'UNAUTHORIZED',
      noCookieMe
    );

    const noCookieList = await getJson('/api/feedback/admin/list');
    check(
      '未携带 OJ Cookie 时反馈列表返回 401',
      noCookieList.success === false && noCookieList.error?.code === 'UNAUTHORIZED',
      noCookieList
    );

    const staleLogin = await postJson('/api/feedback/admin/login', { password: 'x' });
    check('口令登录接口已下线（404 NOT_FOUND）', staleLogin.status === 404 && staleLogin.json?.error?.code === 'NOT_FOUND', staleLogin.status);

    const me1 = await getJson('/api/admin/me', asUser(1));
    check(
      'admin(uid=1) 身份识别为 admin',
      me1.success === true && me1.user?.uid === 1 && me1.user?.level === 'admin' && typeof me1.user?.name === 'string',
      me1
    );

    const me991 = await getJson('/api/admin/me', asUser(991));
    check('dev(uid=991) 身份识别为 dev', me991.success === true && me991.user?.level === 'dev', me991);

    const meUnknown = await getJson('/api/admin/me', { Cookie: 'uid=500' });
    check(
      'OJ 不认识该 Cookie 时返回 401 UNAUTHORIZED',
      meUnknown.success === false && meUnknown.error?.code === 'UNAUTHORIZED',
      meUnknown
    );

    const meNotAdmin = await getJson('/api/admin/me', asUser(42));
    check(
      'OJ 已登录但不在名单时返回 403 FORBIDDEN',
      meNotAdmin.success === false && meNotAdmin.error?.code === 'FORBIDDEN',
      meNotAdmin
    );

    /* ---------------- 4. 反馈管理（admin 可读可操作） ---------------- */

    const list1 = await getJson('/api/feedback/admin/list', asUser(1));
    check(
      'admin(uid=1) 可读取反馈列表（保留原响应形状）',
      list1.ok === true && list1.total === 2 && list1.newCount === 2 && Array.isArray(list1.items),
      { ok: list1.ok, total: list1.total, newCount: list1.newCount }
    );
    check(
      '反馈附件 URL 保留（列表返回可访问路径）',
      Array.isArray(list1.items?.[0]?.attachments) || Array.isArray(list1.items?.[1]?.attachments)
    );
    check('截图落盘到临时 FEEDBACK_DIR/attachments', !!itemA && fs.existsSync(path.join(FEEDBACK_DIR, 'attachments', itemA)));

    const memoLegacyInit = await getJson('/api/feedback/admin/memo', asUser(1));
    check(
      '个人备忘录初始为空',
      memoLegacyInit.ok === true && memoLegacyInit.content === '',
      { ok: memoLegacyInit.ok, content: memoLegacyInit.content }
    );
    const memoLegacySave = await postJson('/api/feedback/admin/memo', { content: '自检备忘录 · admin' }, asUser(1));
    const memoLegacyRead = await getJson('/api/feedback/admin/memo', asUser(1));
    check(
      '个人备忘录保存并读回（按 uid 隔离文件）',
      memoLegacySave.status === 200 &&
        memoLegacyRead.ok === true &&
        memoLegacyRead.content === '自检备忘录 · admin' &&
        fs.existsSync(path.join(ADMIN_DIR, 'memo-1.json')),
      memoLegacySave.status
    );
    const memoTooLong = await postJson('/api/feedback/admin/memo', { content: 'y'.repeat(50001) }, asUser(1));
    check('备忘录超长被拒绝（400）', memoTooLong.status === 400, memoTooLong.status);

    const memoDev = await getJson('/api/admin/memo', asUser(991));
    check('备忘录按 uid 隔离（dev 读不到 admin 的内容）', memoDev.success === true && memoDev.content === '', memoDev);

    const statusChange = await postJson('/api/feedback/admin/status', { id: itemA, status: 'handled' }, asUser(1));
    const list2 = await getJson('/api/feedback/admin/list', asUser(1));
    check(
      '反馈状态流转为已处理',
      statusChange.status === 200 && statusChange.json?.ok === true && list2.newCount === 1,
      { status: statusChange.status, newCount: list2.newCount }
    );

    const delBad = await postJson('/api/feedback/admin/delete', { id: 'bad id!' }, asUser(1));
    check('删除非法反馈 ID 返回 400', delBad.status === 400, delBad.status);

    const delPost = await postJson('/api/feedback/admin/delete', { id: itemA }, asUser(1));
    const list3 = await getJson('/api/feedback/admin/list', asUser(1));
    check(
      '删除反馈（POST /delete）成功并清理附件目录',
      delPost.status === 200 &&
        delPost.json?.ok === true &&
        list3.total === 1 &&
        !fs.existsSync(path.join(FEEDBACK_DIR, 'attachments', itemA)),
      { status: delPost.status, total: list3.total }
    );

    const delAgain = await postJson('/api/feedback/admin/delete', { id: itemA }, asUser(1));
    check('重复删除返回 404', delAgain.status === 404, delAgain.status);

    const delRest = await del(`/api/feedback/admin/item/${encodeURIComponent(itemB)}`, asUser(1));
    const list4 = await getJson('/api/feedback/admin/list', asUser(1));
    check(
      '删除反馈（DELETE /item/:id）后列表清空',
      delRest.status === 200 && list4.total === 0 && list4.newCount === 0,
      { status: delRest.status, total: list4.total }
    );

    /* ---------------- 5. 管理 API：名单 / 概览 / 公告 / 审计 ---------------- */

    const adminAdmins = await getJson('/api/admin/admins', asUser(1));
    check(
      'admin 访问管理员名单被拒绝（403 FORBIDDEN）',
      adminAdmins.success === false && adminAdmins.error?.code === 'FORBIDDEN',
      adminAdmins
    );
    const adminAdd = await postJson('/api/admin/admins', { uid: 7, level: 'admin' }, asUser(1));
    check('admin 添加管理员被拒绝（403）', adminAdd.status === 403, adminAdd.status);
    const adminAnnounce = await postJson('/api/admin/announcement', { text: 'admin 不应该能改' }, asUser(1));
    check('admin 修改公告被拒绝（403）', adminAnnounce.status === 403, adminAnnounce.status);

    const devAdminsInit = await getJson('/api/admin/admins', asUser(991));
    const devList = Array.isArray(devAdminsInit.dev) ? devAdminsInit.dev : [];
    const adminListInit = Array.isArray(devAdminsInit.admin) ? devAdminsInit.admin : [];
    check(
      'dev 可读管理员名单，初始 dev=[991] / admin=[1]',
      devAdminsInit.success === true &&
        devList.some((a) => a.uid === 991) &&
        adminListInit.some((a) => a.uid === 1) &&
        devList.every((a) => typeof a.name === 'string' && typeof a.addedAt === 'string'),
      { dev: devList.map((a) => a.uid), admin: adminListInit.map((a) => a.uid) }
    );

    const summary = await getJson('/api/admin/summary', asUser(991));
    check(
      '概览统计包含反馈 / 工具 / 管理员 / 最近审计',
      summary.success === true &&
        summary.feedback?.total === 0 &&
        typeof summary.feedback?.pending === 'number' &&
        typeof summary.tools?.pendingReview === 'number' &&
        typeof summary.tools?.totalDownloads === 'number' &&
        typeof summary.admins?.dev === 'number' &&
        typeof summary.admins?.admin === 'number' &&
        Array.isArray(summary.recentAudit),
      summary
    );

    const audit1 = await getJson('/api/admin/audit?limit=200', asUser(1));
    const auditItems1 = audit1.items || [];
    check(
      '审计日志记录反馈写操作（含 uid/level/action/target/ts）',
      audit1.success === true &&
        auditItems1.some((it) => it.action === 'feedback.status' && it.uid === 1 && it.level === 'admin') &&
        auditItems1.every((it) => typeof it.ts === 'string' && !Number.isNaN(Date.parse(it.ts))),
      { total: audit1.total, sample: auditItems1.slice(0, 3) }
    );
    check('审计追加写入 audit.jsonl', fs.existsSync(path.join(ADMIN_DIR, 'audit.jsonl')));

    const auditFiltered = await getJson('/api/admin/audit?action=feedback.status&uid=1', asUser(1));
    check(
      '审计日志支持按动作与 uid 筛选',
      auditFiltered.success === true &&
        (auditFiltered.items || []).length >= 1 &&
        auditFiltered.items.every((it) => it.action === 'feedback.status' && it.uid === 1),
      auditFiltered
    );

    const auditPage = await getJson('/api/admin/audit?limit=2', asUser(1));
    check(
      '审计日志支持分页（limit/total）',
      auditPage.success === true &&
        (auditPage.items || []).length <= 2 &&
        auditPage.limit === 2 &&
        auditPage.total >= (auditPage.items || []).length,
      { items: (auditPage.items || []).length, total: auditPage.total }
    );

    const announcementInit = await getJson('/api/admin/announcement', asUser(1));
    check(
      '公告初始为空且任意管理员可读',
      announcementInit.success === true && typeof announcementInit.announcement?.text === 'string',
      announcementInit
    );

    const announceText = '今晚 22:00 进行站点维护，后台操作会短暂中断。';
    const announceSave = await postJson('/api/admin/announcement', { text: announceText }, asUser(991));
    const announceRead = await getJson('/api/admin/announcement', asUser(1));
    check(
      'dev 可写公告，admin 可读',
      announceSave.status === 200 &&
        announceSave.json?.announcement?.text === announceText &&
        announceRead.announcement?.text === announceText &&
        fs.existsSync(path.join(ADMIN_DIR, 'announcement.json')),
      { status: announceSave.status, read: announceRead.announcement?.text }
    );

    const auditBeforeAdd = (await getJson('/api/admin/audit?limit=200', asUser(991))).total || 0;

    const addAdmin = await postJson('/api/admin/admins', { uid: 42, level: 'admin' }, asUser(991));
    check(
      'dev 可添加 admin（uid=42）',
      addAdmin.status === 200 &&
        addAdmin.json?.success === true &&
        (addAdmin.json.admin || []).some((a) => a.uid === 42),
      addAdmin.json
    );

    const me42 = await getJson('/api/admin/me', asUser(42));
    check('新授予的 admin 下一次请求即生效', me42.success === true && me42.user?.level === 'admin', me42);

    const devOnly42 = await getJson('/api/admin/admins', asUser(42));
    check('新授予的 admin 仍不能访问管理员管理（403）', devOnly42.success === false && devOnly42.error?.code === 'FORBIDDEN', devOnly42);

    const remove991 = await del('/api/admin/admins/991', asUser(991));
    check(
      '移除内置 dev(991) 被拒绝（400）',
      remove991.status === 400 && remove991.json?.success === false,
      { status: remove991.status, body: remove991.json }
    );

    const remove42 = await del('/api/admin/admins/42', asUser(991));
    check(
      'dev 可移除 admin(42)',
      remove42.status === 200 && (remove42.json?.admin || []).every((a) => a.uid !== 42),
      remove42.json
    );

    const me42After = await getJson('/api/admin/me', asUser(42));
    check('被移除后立即失去权限（403）', me42After.success === false && me42After.error?.code === 'FORBIDDEN', me42After);

    const removeAgain = await del('/api/admin/admins/42', asUser(991));
    check('移除不在名单中的 uid 返回 404', removeAgain.status === 404, removeAgain.status);

    const me99 = await getJson('/api/admin/me', asUser(99));
    const toolQueueNoCookie = await getJson('/api/tools/admin/queue');
    const toolQueueAs42 = await getJson('/api/tools/admin/queue', asUser(42));
    check(
      '工具审核接口同样校验 OJ 身份（无 Cookie 401 / 非管理员 403）',
      toolQueueNoCookie.ok === false &&
        toolQueueNoCookie.code === 'UNAUTHORIZED' &&
        toolQueueAs42.ok === false &&
        toolQueueAs42.code === 'FORBIDDEN',
      { noCookie: toolQueueNoCookie?.code, as42: toolQueueAs42?.code, me99: me99?.error }
    );

    const auditAfter = await getJson('/api/admin/audit?limit=200', asUser(991));
    const auditActions = (auditAfter.items || []).map((it) => it.action);
    check(
      '审计日志随管理操作增长并覆盖 admin.add / admin.remove / announcement.update',
      (auditAfter.total || 0) > auditBeforeAdd &&
        auditActions.includes('admin.add') &&
        auditActions.includes('admin.remove') &&
        auditActions.includes('announcement.update'),
      { before: auditBeforeAdd, after: auditAfter.total, actions: [...new Set(auditActions)] }
    );

    const memoAdmin = await getJson('/api/admin/memo', asUser(1));
    const memoDevWrite = await postJson('/api/admin/memo', { content: 'dev 专属备忘录' }, asUser(991));
    const memoDevRead = await getJson('/api/admin/memo', asUser(991));
    check(
      '备忘录 API 按 uid 隔离（admin/dev 各存各的）',
      memoAdmin.content === '自检备忘录 · admin' &&
        memoDevWrite.status === 200 &&
        memoDevRead.content === 'dev 专属备忘录' &&
        fs.existsSync(path.join(ADMIN_DIR, 'memo-991.json')),
      { admin: memoAdmin.content, dev: memoDevRead.content }
    );

    /* ---------------- 5.5 赞助名单与赞赏码（后台维护 + 公开只读） ---------------- */

    const sponsorsAdminInit = await getJson('/api/admin/sponsors', asUser(1));
    check(
      'admin 可读赞助名单（未维护时回退内置副本并标记来源）',
      sponsorsAdminInit.success === true &&
        Array.isArray(sponsorsAdminInit.list) &&
        sponsorsAdminInit.list.length === repoSponsors.list.length &&
        sponsorsAdminInit.exists === false &&
        sponsorsAdminInit.source === 'repo',
      { count: sponsorsAdminInit.list?.length, source: sponsorsAdminInit.source }
    );

    const sponsorsPutAnon = await putJson('/api/admin/sponsors', { list: [] });
    check(
      '未登录修改赞助名单被拒（401 UNAUTHORIZED）',
      sponsorsPutAnon.status === 401 && sponsorsPutAnon.json?.error?.code === 'UNAUTHORIZED',
      sponsorsPutAnon.status
    );

    const sponsorsPut42 = await putJson('/api/admin/sponsors', { list: [] }, asUser(42));
    check('非管理员修改赞助名单被拒（403 FORBIDDEN）', sponsorsPut42.status === 403, sponsorsPut42.status);

    const sponsorPayload = [
      { name: '@President', amount: '￥50.42', date: '2026-01-01' },
      { name: '张先生', amount: '50' },
      { name: '匿名同学', amount: 5 }
    ];
    const sponsorsPut = await putJson('/api/admin/sponsors', { list: sponsorPayload }, asUser(1));
    check(
      'admin 可保存赞助名单（数字金额自动补 ￥、可选日期保留）',
      sponsorsPut.status === 200 &&
        sponsorsPut.json?.success === true &&
        sponsorsPut.json.list?.length === 3 &&
        sponsorsPut.json.list[0].amount === '￥50.42' &&
        sponsorsPut.json.list[1].amount === '￥50' &&
        sponsorsPut.json.list[2].amount === '￥5' &&
        sponsorsPut.json.list[0].date === '2026-01-01' &&
        typeof sponsorsPut.json.updatedAt === 'string',
      { status: sponsorsPut.status, list: sponsorsPut.json?.list }
    );

    const sponsorsPublicAfter = await get('/api/sponsors');
    check(
      '公开 /api/sponsors 立即反映后台修改，且只暴露 name/amount',
      sponsorsPublicAfter.status === 200 &&
        sponsorsPublicAfter.json?.success === true &&
        sponsorsPublicAfter.json.list?.length === 3 &&
        sponsorsPublicAfter.json.list[0].name === '@President' &&
        sponsorsPublicAfter.json.list[0].amount === '￥50.42' &&
        sponsorsPublicAfter.json.list.every((it) => Object.keys(it).sort().join(',') === 'amount,name') &&
        typeof sponsorsPublicAfter.json.updatedAt === 'string',
      sponsorsPublicAfter.json
    );

    const sponsorsFile = path.join(SITE_DIR, 'sponsors.json');
    const sponsorsDisk = JSON.parse(await fsp.readFile(sponsorsFile, 'utf8'));
    const siteDirTmpFiles = (await fsp.readdir(SITE_DIR)).filter((f) => f.includes('.tmp'));
    check(
      'sponsors.json 原子落盘（合法 JSON、无残留 .tmp）',
      Array.isArray(sponsorsDisk.list) && sponsorsDisk.list.length === 3 && siteDirTmpFiles.length === 0,
      { list: sponsorsDisk.list?.length, tmpLeft: siteDirTmpFiles }
    );

    const badSponsorCases = [
      [[{ name: '', amount: '1' }], '空名字'],
      [[{ name: '合法', amount: '' }], '空金额'],
      [[{ name: '合法', amount: '-1' }], '负数金额'],
      [[{ name: '合法', amount: '1', date: '2026/01/01' }], '非法日期']
    ];
    const badSponsorStatuses = [];
    for (const [list, label] of badSponsorCases) {
      const r = await putJson('/api/admin/sponsors', { list }, asUser(1));
      badSponsorStatuses.push({ label, status: r.status, message: r.json?.error?.message });
    }
    const tooManySponsors = Array.from({ length: 201 }, (_, i) => ({ name: `赞助者${i}`, amount: '1' }));
    const tooManySponsorsRes = await putJson('/api/admin/sponsors', { list: tooManySponsors }, asUser(1));
    check(
      '赞助名单校验：空名字 / 空金额 / 负数 / 非法日期 / 超 200 条均拒绝（400）',
      badSponsorStatuses.every((r) => r.status === 400) && tooManySponsorsRes.status === 400,
      [...badSponsorStatuses, { label: '超 200 条', status: tooManySponsorsRes.status }]
    );

    const sponsorsAudit = await getJson('/api/admin/audit?action=sponsors.update', asUser(1));
    check(
      '赞助名单修改写入审计日志（sponsors.update）',
      sponsorsAudit.success === true &&
        (sponsorsAudit.items || []).some((it) => it.action === 'sponsors.update' && it.uid === 1),
      { total: sponsorsAudit.total }
    );

    const qrUpload = await postJson(
      '/api/admin/donate-qr',
      { data: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
      asUser(1)
    );
    check(
      'admin 可上传 PNG 赞赏码（JSON data URL）',
      qrUpload.status === 200 &&
        qrUpload.json?.success === true &&
        qrUpload.json.type === 'png' &&
        qrUpload.json.exists === true,
      { status: qrUpload.status, meta: qrUpload.json }
    );

    const qrPublic = await get('/api/donate-qr');
    check(
      '公开 /api/donate-qr 返回上传的 PNG 且禁止缓存',
      qrPublic.status === 200 &&
        String(qrPublic.headers['content-type'] || '').includes('image/png') &&
        String(qrPublic.headers['cache-control'] || '').includes('no-cache') &&
        qrPublic.body.subarray(0, 4).equals(PNG_BYTES.subarray(0, 4)),
      { status: qrPublic.status, type: qrPublic.headers['content-type'] }
    );
    check('赞赏码落盘为站点数据目录的 donate-qr.png', fs.existsSync(path.join(SITE_DIR, 'donate-qr.png')));

    const qrRaw = await request(
      SITE_PORT,
      'POST',
      '/api/admin/donate-qr',
      { 'Content-Type': 'image/png', ...asUser(1) },
      PNG_BYTES
    );
    check('admin 可用 image/png 裸二进制上传赞赏码', qrRaw.status === 200 && qrRaw.json?.type === 'png', qrRaw.status);

    const gifQr = await postJson(
      '/api/admin/donate-qr',
      { data: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' },
      asUser(1)
    );
    const textQr = await postJson('/api/admin/donate-qr', { data: 'data:text/plain;base64,aGVsbG8=' }, asUser(1));
    const hugeQr = await request(
      SITE_PORT,
      'POST',
      '/api/admin/donate-qr',
      { 'Content-Type': 'image/png', ...asUser(1) },
      Buffer.concat([PNG_BYTES, Buffer.alloc(2 * 1024 * 1024, 0)])
    );
    check(
      '赞赏码校验：GIF / 非图片 / 超过 2MB 均拒绝（400）',
      gifQr.status === 400 && textQr.status === 400 && hugeQr.status === 400,
      { gif: gifQr.status, text: textQr.status, huge: hugeQr.status }
    );

    const qrDelete = await del('/api/admin/donate-qr', asUser(1));
    check('admin 可删除赞赏码', qrDelete.status === 200 && qrDelete.json?.removed === true, qrDelete.json);

    const qrAfterDelete = await get('/api/donate-qr');
    const qrMetaAfter = await getJson('/api/admin/donate-qr', asUser(1));
    check(
      '删除后公开接口 404 且不回退内置旧图（写删除标记）',
      qrAfterDelete.status === 404 &&
        qrAfterDelete.json?.success === false &&
        qrMetaAfter.exists === false &&
        fs.existsSync(path.join(SITE_DIR, 'donate-qr.deleted')),
      { status: qrAfterDelete.status, meta: qrMetaAfter }
    );

    const qrReupload = await postJson(
      '/api/admin/donate-qr',
      { data: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
      asUser(1)
    );
    const qrAfterReupload = await get('/api/donate-qr');
    check(
      '重新上传后删除标记清除、公开接口恢复 200',
      qrReupload.status === 200 &&
        !fs.existsSync(path.join(SITE_DIR, 'donate-qr.deleted')) &&
        qrAfterReupload.status === 200,
      { upload: qrReupload.status, publicStatus: qrAfterReupload.status }
    );

    const qrAudit = await getJson('/api/admin/audit?action=donate-qr.update', asUser(1));
    const qrDeleteAudit = await getJson('/api/admin/audit?action=donate-qr.delete', asUser(1));
    check(
      '赞赏码上传 / 删除写入审计日志',
      (qrAudit.items || []).some((it) => it.action === 'donate-qr.update') &&
        (qrDeleteAudit.items || []).some((it) => it.action === 'donate-qr.delete'),
      { update: qrAudit.total, remove: qrDeleteAudit.total }
    );

    /* ---------------- 6. 工具商店审核全流程 ---------------- */

    const tokenRes = await postJson('/api/tools/dev/token', { uid: 2, name: '自检作者' });
    const devToken = tokenRes.json?.token;
    check(
      '工具商店开发令牌签发（公开 API 语义不变）',
      tokenRes.status === 200 && tokenRes.json?.ok === true && typeof devToken === 'string',
      tokenRes.status
    );

    const makeZip = (id, name, version, author) => {
      const entries = new Map();
      entries.set(
        'manifest.json',
        Buffer.from(
          JSON.stringify(
            {
              id,
              name,
              version,
              entry: 'index.html',
              author,
              category: 'utility',
              summary: `${name} 的简介`,
              description: `${name} 的详细说明`,
              permissions: [],
              network: { allowed: false, domains: [] }
            },
            null,
            2
          ),
          'utf8'
        )
      );
      entries.set('index.html', Buffer.from(`<!doctype html><title>${name}</title><p>self check</p>`, 'utf8'));
      entries.set('README.md', Buffer.from(`# ${name}\n`, 'utf8'));
      return buildZip(entries);
    };

    const zipA = makeZip('local_check_tool', '自检工具', '1.2.0', 2);
    const submitA = await request(
      SITE_PORT,
      'POST',
      '/api/tools/submit',
      { 'Content-Type': 'application/zip', Authorization: `Bearer ${devToken}` },
      zipA
    );
    check(
      '工具提交进入待审队列（public API 语义不变）',
      submitA.status === 201 && submitA.json?.ok === true && submitA.json?.status === 'pending',
      { status: submitA.status, body: submitA.json }
    );

    const queue0 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具审核队列可读（待审 1 条）',
      queue0.ok === true && Array.isArray(queue0.pending) && queue0.pending.length === 1,
      { pending: queue0.pending?.length }
    );

    const approve = await postJson('/api/tools/admin/local_check_tool/approve', {}, asUser(1));
    const queue1 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具审核通过后上架（published 1）',
      approve.status === 200 &&
        approve.json?.ok === true &&
        Array.isArray(queue1.published) &&
        queue1.published.some((t) => t.id === 'local_check_tool'),
      { status: approve.status, published: queue1.published?.length }
    );

    const toolDetail = await getJson('/api/tools/local_check_tool');
    check('已上架工具详情可访问', toolDetail.ok === true && toolDetail.tool?.id === 'local_check_tool', toolDetail.status || toolDetail.ok);

    const toolDownload = await get('/api/tools/local_check_tool/download');
    check(
      '已上架工具可下载并累计下载量',
      toolDownload.status === 200 && toolDownload.body.length > 0,
      { status: toolDownload.status, length: toolDownload.body.length }
    );

    const summary2 = await getJson('/api/admin/summary', asUser(991));
    check(
      '概览统计反映工具上架与下载量',
      summary2.success === true &&
        summary2.tools?.published >= 1 &&
        summary2.tools?.totalDownloads >= 1,
      summary2.tools
    );

    const takedown = await postJson('/api/tools/admin/local_check_tool/takedown', { reason: '自检下架' }, asUser(1));
    const queue2 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具下架后进入 takenDown 列表',
      takedown.status === 200 &&
        takedown.json?.ok === true &&
        (queue2.takenDown || []).some((t) => t.id === 'local_check_tool'),
      { status: takedown.status, takenDown: queue2.takenDown?.length }
    );

    const restore = await postJson('/api/tools/admin/local_check_tool/restore', {}, asUser(1));
    const queue3 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具恢复上架（published 再次可见）',
      restore.status === 200 &&
        (queue3.published || []).some((t) => t.id === 'local_check_tool'),
      { status: restore.status, published: queue3.published?.length }
    );

    const zipB = makeZip('local_check_rejected', '自检被驳回工具', '1.0.0', 2);
    const submitB = await request(
      SITE_PORT,
      'POST',
      '/api/tools/submit',
      { 'Content-Type': 'application/zip', Authorization: `Bearer ${devToken}` },
      zipB
    );
    check('第二个工具提交成功（待审）', submitB.status === 201 && submitB.json?.status === 'pending', submitB.status);

    const reject = await postJson('/api/tools/admin/local_check_rejected/reject', { reason: '自检：不合规' }, asUser(1));
    const queue4 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具驳回后进入 rejected 列表并记录原因',
      reject.status === 200 &&
        reject.json?.ok === true &&
        (queue4.rejected || []).some((t) => t.id === 'local_check_rejected'),
      { status: reject.status, rejected: queue4.rejected?.length }
    );

    const delTool = await del('/api/tools/admin/local_check_rejected?scope=all', asUser(1));
    const queue5 = await getJson('/api/tools/admin/queue', asUser(1));
    check(
      '工具删除后从队列移除',
      delTool.status === 200 && (queue5.rejected || []).every((t) => t.id !== 'local_check_rejected'),
      { status: delTool.status, rejected: queue5.rejected?.length }
    );

    const toolLogs = await getJson('/api/tools/admin/logs?limit=50', asUser(1));
    check(
      '工具商店自身审计日志可查看',
      toolLogs.ok === true && Array.isArray(toolLogs.items) && toolLogs.items.length > 0,
      { items: toolLogs.items?.length }
    );

    const auditTools = await getJson('/api/admin/audit?limit=200', asUser(991));
    const toolAuditActions = new Set((auditTools.items || []).map((it) => it.action));
    check(
      '后台审计日志覆盖工具审核 / 下架 / 恢复 / 驳回 / 删除',
      ['tools.approve', 'tools.takedown', 'tools.restore', 'tools.reject', 'tools.delete'].every((a) =>
        toolAuditActions.has(a)
      ),
      [...toolAuditActions]
    );

    /* ---------------- 7. OJ 不可达兜底（503，不崩服务） ---------------- */

    siteAlt = spawnSite(SITE_PORT_ALT, {
      GITLAB_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      FEEDBACK_DIR,
      TOOLS_DATA_DIR: TOOLS_DIR,
      ADMIN_DATA_DIR: ADMIN_DIR,
      SITE_DATA_DIR: SITE_DIR,
      OJ_BASE_URL: `http://127.0.0.1:${DEAD_OJ_PORT}`
    });
    const altUp = await waitFor(SITE_PORT_ALT, '/healthz');
    check('备用实例（OJ 地址不可达）仍可启动', altUp);
    if (altUp) {
      const ojDown = await getJson('/api/admin/me', asUser(1), SITE_PORT_ALT);
      check(
        'OJ 不可达时管理接口返回 503 OJ_UNAVAILABLE',
        ojDown.success === false && ojDown.error?.code === 'OJ_UNAVAILABLE',
        ojDown
      );
      const ojDownPage = await get('/admin', {}, SITE_PORT_ALT);
      check('OJ 不可达时后台页面仍可打开（前端自行显示提示）', ojDownPage.status === 200, ojDownPage.status);
    }

    /* ---------------- 8. 数据文件落盘检查 ---------------- */

    const dataFiles = ['admins.json', 'audit.jsonl', 'announcement.json', 'memo-1.json', 'memo-991.json'];
    const missing = dataFiles.filter((f) => !fs.existsSync(path.join(ADMIN_DIR, f)));
    check(
      '管理数据文件全部落盘（名单 / 审计 / 公告 / 备忘录）',
      missing.length === 0,
      missing
    );
    const siteDataFiles = ['sponsors.json', 'donate-qr.png'];
    const missingSiteData = siteDataFiles.filter((f) => !fs.existsSync(path.join(SITE_DIR, f)));
    check('站点内容数据落盘（赞助名单 / 赞赏码图片）', missingSiteData.length === 0, missingSiteData);

    const adminsJson = JSON.parse(await fsp.readFile(path.join(ADMIN_DIR, 'admins.json'), 'utf8'));
    check(
      'admins.json 自愈保证 991 始终在 dev 组',
      Array.isArray(adminsJson.dev) &&
        adminsJson.dev.some((a) => Number(a.uid) === 991) &&
        !(adminsJson.admin || []).some((a) => Number(a.uid) === 991),
      adminsJson
    );
    const auditLines = (await fsp.readFile(path.join(ADMIN_DIR, 'audit.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean);
    let auditParsed = 0;
    for (const line of auditLines) {
      try {
        JSON.parse(line);
        auditParsed++;
      } catch (e) {
        /* 忽略坏行 */
      }
    }
    check(
      'audit.jsonl 为逐行合法 JSON',
      auditLines.length > 0 && auditParsed === auditLines.length,
      { lines: auditLines.length, parsed: auditParsed }
    );

    /* ---------------- 汇总 ---------------- */

    const failed = checks.filter((c) => !c.ok);
    console.log('');
    if (failed.length === 0) {
      console.log(`✓ site 自检全部通过：${checks.length}/${checks.length}`);
    } else {
      console.log(`✗ site 自检失败 ${failed.length}/${checks.length} 项：`);
      for (const f of failed) console.log(`   - ${f.name}`);
    }
    return failed.length === 0;
  } finally {
    // 清理：先停站点进程，再关 mock，最后删临时目录
    for (const s of [site, siteAlt]) {
      if (s && !s.killed) {
        s.kill();
        await sleep(120);
      }
    }
    for (const s of [site, siteAlt]) {
      if (s && !s.killed) s.kill('SIGKILL');
    }
    for (const srv of servers) await new Promise((r) => srv.close(() => r()));
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main()
  .then((ok) => {
    process.exit(ok ? 0 : 1);
  })
  .catch((e) => {
    console.error('');
    console.error('✗ site 自检异常终止：', e && e.stack ? e.stack : e);
    const failed = checks.filter((c) => !c.ok);
    for (const f of failed) console.error(`   - 失败用例：${f.name}`);
    process.exit(1);
  });
