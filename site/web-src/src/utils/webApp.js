// 官网 landing 的「网页版」入口地址。
// 默认沿用同源相对路径 sitePath('web/')（线上 = https://jx.7fa4.cn:8888/7fa4-chat/web/）；
// 支持 ?weburl=<绝对 http(s) 地址> 覆盖，让别的入口（如 chat.forfof.cloud）把用户引到自托管的网页版。
import { sitePath } from './siteBase';
import { DEFAULT_WEB_APP_URL, readWebUrl } from './webAppUrl';

export { DEFAULT_WEB_APP_URL, normalizeWebUrl, readWebUrl } from './webAppUrl';

const OVERRIDE_URL = readWebUrl(typeof window !== 'undefined' ? window.location.search : '');

// 链接用 href：有 weburl 时用覆盖地址（绝对），否则沿用同源相对路径
export const WEB_APP_HREF = OVERRIDE_URL || sitePath('web/');
// 展示/复制用：始终是完整地址
export const WEB_APP_URL = OVERRIDE_URL || DEFAULT_WEB_APP_URL;
