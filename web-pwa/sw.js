/* 7FA4 Chat 网页版 Service Worker
 *
 * 目标：让「添加到主屏幕」出来的独立窗口真正可安装，并且断网时至少能打开外壳。
 * 边界：只缓存本应用的构建产物；OJ 接口（/chat/*、/api/*、/static/* 等）一律不拦截，
 *       有无网络、是否登录完全交给页面自身逻辑，SW 不替它们做任何兜底。
 *
 * 策略：
 *   - 页面导航：网络优先，成功即刷新外壳缓存，失败回落到缓存里的 index.html
 *   - 构建产物（assets/，文件名带 hash）：缓存优先
 *   - 其余请求：直接放行
 */

const SHELL_CACHE = '7fa4-web-shell-v1'
const ASSET_CACHE = '7fa4-web-assets-v1'
const CACHE_PREFIX = '7fa4-web-'

// 本站资源前缀（sw.js 与本文件同级），支持部署在任意子路径下
const BASE = self.location.pathname.replace(/sw\.js$/, '')
const ORIGIN = self.location.origin
const SHELL_URL = BASE + 'index.html'
const ASSET_PREFIX = BASE + 'assets/'

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE)
      try {
        const res = await fetch(SHELL_URL, { cache: 'reload', credentials: 'same-origin' })
        if (res.ok) await cache.put(SHELL_URL, res)
      } catch (err) {
        // 首次装不齐外壳不算失败，下次打开页面再补
      }
      await self.skipWaiting()
    })()
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = [SHELL_CACHE, ASSET_CACHE]
      const names = await caches.keys()
      await Promise.all(
        names.filter((n) => n.startsWith(CACHE_PREFIX) && !keep.includes(n)).map((n) => caches.delete(n))
      )
      await self.clients.claim()
    })()
  )
})

const isHtml = (res) => {
  const type = res.headers.get('content-type') || ''
  return res.ok && type.includes('text/html')
}

async function handleNavigate(request) {
  const cache = await caches.open(SHELL_CACHE)
  try {
    const res = await fetch(request)
    if (isHtml(res)) await cache.put(SHELL_URL, res.clone())
    return res
  } catch (err) {
    const cached = await cache.match(SHELL_URL)
    return cached || Response.error()
  }
}

async function handleAsset(request) {
  const cache = await caches.open(ASSET_CACHE)
  const hit = await cache.match(request)
  if (hit) return hit
  const res = await fetch(request)
  if (res.ok) await cache.put(request, res.clone())
  return res
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== ORIGIN) return

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request))
    return
  }
  if (url.pathname.startsWith(ASSET_PREFIX)) {
    event.respondWith(handleAsset(request))
  }
})
