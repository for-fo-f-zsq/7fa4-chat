'use strict';

/**
 * 站点侧 SemVer 解析与比较（与 src/shared/tool-protocol.js 的 SemVer 2.0.0 规则保持一致，
 * 但对非法版本字符串返回 null，以便包校验逻辑直接判定合法性）。
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;
const NUMERIC_IDENT_RE = /^\d+$/;

function parseSemver(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = SEMVER_RE.exec(s);
  if (!m) return null;
  const pre = m[5]
    ? m[5].split('.').filter(Boolean).map((id) => (NUMERIC_IDENT_RE.test(id) ? Number(id) : id))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    extra: m[4] !== undefined ? [Number(m[4])] : [],
    pre
  };
}

/**
 * 比较两个 SemVer 字符串：a < b 返回 -1，a == b 返回 0，a > b 返回 1。
 * 遵循 SemVer 2.0.0 预发布优先级规则：
 *   1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta < 1.0.0-beta.2 < 1.0.0-beta.11 < 1.0.0-rc.1 < 1.0.0
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const extraLen = Math.max(pa.extra.length, pb.extra.length);
  for (let i = 0; i < extraLen; i++) {
    const x = pa.extra[i] || 0;
    const y = pb.extra[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }

  const aHasPre = pa.pre.length > 0;
  const bHasPre = pb.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre) return 1;
  if (!bHasPre) return -1;

  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xNum = typeof x === 'number';
    const yNum = typeof y === 'number';
    if (xNum && yNum) return x > y ? 1 : -1;
    if (xNum && !yNum) return -1;
    if (!xNum && yNum) return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

module.exports = {
  parseSemver,
  compareSemver
};
