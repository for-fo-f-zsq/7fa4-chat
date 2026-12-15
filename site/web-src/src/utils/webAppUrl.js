// 官网 landing「网页版」入口地址的纯函数（无 DOM 依赖，可在 Node 里单测）。

export const DEFAULT_WEB_APP_URL = 'https://jx.7fa4.cn:8888/7fa4-chat/web/';

// 只接受绝对 http(s) 地址；规范化成带尾斜杠、去掉 query/hash 的地址。非法输入返回 ''。
export function normalizeWebUrl(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!url.hostname) return '';
  url.hash = '';
  url.search = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  return url.toString();
}

// 读取页面查询串里的 weburl 覆盖值；缺省/非法返回 ''。
export function readWebUrl(search) {
  try {
    return normalizeWebUrl(new URLSearchParams(search || '').get('weburl'));
  } catch {
    return '';
  }
}
