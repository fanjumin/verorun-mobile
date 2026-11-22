/* ============================================================
 * VeroRun Mobile — Service Worker
 *
 * 作用域固定为 /m/（与页面 URL /m/ 对齐，见 admin/routes/mobile.py）。
 * 只接管 /m/ 下的静态壳；/admin/** 是接口与登录页，**不进缓存**，
 * 否则登录态、SSE 流会被缓存层搅乱。
 *
 * 版本号变更即触发更新：改完 app.js / app.css 记得抬 CACHE 版本。
 * ============================================================ */

const CACHE = 'verorun-mobile-v1';

const SHELL = [
  '/m/',
  '/m/app.css',
  '/m/app.js',
  '/m/i18n/zh-CN.json',
  '/m/i18n/en.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 逐个 add：单个 404 不该让整个安装失败（例如某语言包还没发）
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/m/')) return;

  // 导航请求：先网络（保证发版后能拿到新壳），断网再回缓存
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE);
        cache.put('/m/', fresh.clone()).catch(() => {});
        return fresh;
      } catch (_) {
        const cached = await caches.match('/m/');
        return cached || new Response('', { status: 503, statusText: 'offline' });
      }
    })());
    return;
  }

  // 静态资源：缓存优先，后台回填
  event.respondWith((async () => {
    const cached = await caches.match(req);
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') {
        const cache = await caches.open(CACHE);
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (_) {
      return new Response('', { status: 503, statusText: 'offline' });
    }
  })());
});
