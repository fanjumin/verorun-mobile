/* ============================================================
 * VeroRun Mobile — Service Worker
 *
 * 作用域固定为 /m/（与页面 URL /m/ 对齐，见 admin/routes/mobile.py）。
 * 只接管 /m/ 下的静态壳；/admin/** 是接口与登录页，**不进缓存**，
 * 否则登录态、SSE 流会被缓存层搅乱。
 *
 * 版本号变更即触发更新：改完 app.js / app.css 记得抬 CACHE 版本。
 * ============================================================ */

const CACHE = 'verorun-mobile-v19';

const SHELL = [
  '/m/',
  '/m/app.css',
  '/m/app.js',
  '/m/binding.js',
  '/m/theme.js',
  '/m/conn.js',
  '/m/overview.js',
  '/m/vendor/jsQR.js',
  '/m/i18n/zh-CN.json',
  '/m/i18n/en-US.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 逐个 add：单个 404 不该让整个安装失败（例如某语言包还没发）
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));

    // 品牌图标在 /static/brand/<profile>/ 下，**不在本 SW 的作用域内**，
    // 运行时永远不会被接管 —— 不预热的话离线时顶栏就是一个破图标。
    // 图标清单从 /m/brand 现取，不写死任何文件名。
    try {
      const res = await fetch('/m/brand', { cache: 'no-cache' });
      if (res.ok) {
        const brand = await res.json();
        const urls = new Set([brand.icon_url, ...Object.values(brand.icons || {})]);
        await Promise.all([...urls].filter(Boolean).map((u) => cache.add(u).catch(() => {})));
      }
    } catch (_) { /* 品牌接口不可用不影响装壳 */ }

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
  // 品牌图标在 /static/brand/ 下，不在 /m/ 作用域里；不放行的话，
  // 就算 install 阶段预热进缓存，也永远没有代码把它取出来用。
  const handled = url.pathname.startsWith('/m/') || url.pathname.startsWith('/static/brand/');
  if (!handled) return;

  // 这些不是静态壳，缓存了会骗人：/m/instance 是连通性探针，缓存优先会让
  // 断网时探针命中旧 200，界面继续显示「已连桌面端」；/m/api、/m/mail 是
  // 业务数据，读到旧值比报错更危险。一律不接管，交给网络——断网就是失败，
  // 这正是五态判定想看到的结果。
  const NO_CACHE = ['/m/instance', '/m/bindings'];
  const NO_CACHE_PREFIX = ['/m/api/', '/m/mail/', '/m/pair/', '/m/auth/'];
  if (NO_CACHE.includes(url.pathname) || NO_CACHE_PREFIX.some((p) => url.pathname.startsWith(p))) return;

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
