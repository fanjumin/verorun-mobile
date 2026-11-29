/* ============================================================
 * VeroRun Mobile — Service Worker
 *
 * 作用域固定为 /m/（与页面 URL /m/ 对齐，见 admin/routes/mobile.py）。
 * 只接管 /m/ 下的静态壳；/admin/** 是接口与登录页，**不进缓存**，
 * 否则登录态、SSE 流会被缓存层搅乱。
 *
 * 版本号变更即触发更新：改完 app.js / app.css 记得抬 CACHE 版本。
 * ============================================================ */

const CACHE = 'verorun-mobile-v33';

const SHELL = [
  '/m/',
  '/m/app.css',
  '/m/app.js',
  '/m/binding.js',
  '/m/theme.js',
  '/m/conn.js',
  '/m/overview.js',
  '/m/core/storage.js',
  '/m/ui/markdown.js',
  '/m/ui/sheet.js',
  '/m/vendor/jsQR.js',
  // Ed25519 降级引擎：binding.js 依赖全局 nacl。index.html 同步注入，
  // 不预热的话「首次安装即断网」时配对页会缺引擎。
  '/m/vendor/tweetnacl.min.js',
  '/m/i18n/zh-CN.json',
  '/m/i18n/en-US.json',
];

/* ============================================================
 * 断网兜底页
 *
 * 这里只服务「缓存里连壳都没有」的极端情况（首次安装就断网）。
 * 原则同样是不出现技术字眼：只说在做什么、该怎么办，并自己重试。
 * ============================================================ */
function offlineResponse() {
  const html = `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;
       font-family:-apple-system,system-ui,sans-serif;background:#0e1116;color:#e9edf2;
       text-align:center;padding:32px}
  h1{font-size:18px;margin:0 0 12px}
  p{font-size:14px;line-height:1.7;opacity:.72;margin:0 0 26px;max-width:26em}
  button{font:inherit;font-size:15px;padding:11px 26px;border:0;border-radius:999px;
         background:#2f6feb;color:#fff}
</style>
<h1>正在连接电脑上的桌面端…</h1>
<p>手机暂时没有连上桌面端。请确认电脑上的程序已经打开、手机与电脑连在同一个 Wi-Fi。这里会自动重试。</p>
<button onclick="location.reload()">立即重试</button>
<script>setTimeout(function(){location.reload();},5000);</script>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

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
        // 没有缓存也不能回一个空白 503：用户看到的会是一张纯白页，
        // 比任何错误都难理解。给一张会说人话、能自愈的页面。
        return cached || offlineResponse();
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
