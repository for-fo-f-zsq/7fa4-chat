import { sitePath } from './siteBase';

/**
 * 后台统一请求封装。
 * - 自动带 same-origin cookie（7FA4 OJ 登录态由浏览器携带）
 * - 401 时广播 admin:auth-error，由 AdminApp 切到「未登录 OJ」态
 * - 503 时广播 admin:oj-down，由 AdminApp 切到「OJ 不可达」态
 * - 返回 { status, ok, data }，不抛网络以外的异常
 */
export async function adminRequest(subPath, opts = {}) {
  const rel = String(subPath || '').replace(/^\/+/, '');
  let res;
  try {
    res = await fetch(sitePath(`api/admin/${rel}`), {
      credentials: 'same-origin',
      ...opts
    });
  } catch (e) {
    return { status: 0, ok: false, data: {}, networkError: true };
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('admin:auth-error', { detail: { status: 401, data } }));
  } else if (res.status === 503) {
    window.dispatchEvent(new CustomEvent('admin:oj-down', { detail: { status: 503, data } }));
  }

  return { status: res.status, ok: res.ok && data?.success !== false, data };
}

export function adminGet(subPath) {
  return adminRequest(subPath);
}

export function adminPost(subPath, body) {
  return adminRequest(subPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
}

export function adminPut(subPath, body) {
  return adminRequest(subPath, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
}

export function adminDelete(subPath) {
  return adminRequest(subPath, { method: 'DELETE' });
}

/** 从任意错误响应里取出可展示的中文文案。 */
export function errorMessage(result, fallback = '操作失败，请稍后重试') {
  if (!result) return fallback;
  if (result.networkError) return '网络错误，请检查连接后重试';
  const err = result.data?.error;
  if (err && typeof err === 'object' && err.message) return err.message;
  if (typeof err === 'string') return err;
  return result.data?.message || fallback;
}
