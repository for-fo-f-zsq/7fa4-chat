'use strict';

const nodeNet = require('net');
const dns = require('dns').promises;

function normalizeHost(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

function isPrivateIpv4(ip) {
  const p = ip.split('.').map(Number);
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  return false;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  let s = normalizeHost(ip);
  if (!s) return true;
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (s.startsWith('::ffff:')) {
    const mapped = s.slice(7);
    if (nodeNet.isIP(mapped) === 4) return isPrivateIpv4(mapped);
    const hexPair = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexPair) {
      const hi = parseInt(hexPair[1], 16);
      const lo = parseInt(hexPair[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(v4);
    }
  }
  const ver = nodeNet.isIP(s);
  if (ver === 4) return isPrivateIpv4(s);
  if (ver === 6) {
    if (s === '::1' || s === '::') return true;
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return false;
}

function isPrivateHost(hostname) {
  const rawHost = normalizeHost(hostname);
  if (!rawHost) return true;
  if (
    rawHost === 'localhost'
    || rawHost.endsWith('.localhost')
    || rawHost.endsWith('.local')
    || rawHost.endsWith('.internal')
    || rawHost === '0.0.0.0'
    || rawHost === '::1'
    || rawHost === '::'
  ) {
    return true;
  }
  const bare = rawHost.split('%')[0];
  if (nodeNet.isIP(bare)) return isPrivateIp(rawHost);
  return false;
}

async function isPrivateTargetUrl(targetUrl, options = {}) {
  let parsed = targetUrl;
  if (typeof targetUrl === 'string') {
    try {
      parsed = new URL(targetUrl.trim());
    } catch {
      return true;
    }
  }
  if (!parsed || typeof parsed.hostname !== 'string') return true;
  const rawHost = normalizeHost(parsed.hostname);
  if (isPrivateHost(rawHost)) return true;
  const bare = rawHost.split('%')[0];
  if (nodeNet.isIP(bare)) return isPrivateIp(rawHost);
  const lookupFn = options.lookup || dns.lookup;
  try {
    const addrs = await lookupFn(rawHost, { all: true });
    if (!Array.isArray(addrs) || addrs.length === 0) return Boolean(options.failClosed);
    if (addrs.some((a) => isPrivateIp(a && a.address))) return true;
  } catch {
    return Boolean(options.failClosed);
  }
  return false;
}

module.exports = {
  isPrivateIp,
  isPrivateHost,
  isPrivateTargetUrl,
};
