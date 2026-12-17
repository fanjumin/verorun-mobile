/* ============================================================
 * VeroRun Mobile — 应用逻辑
 *
 * 设计约束（与核心仓的约定）：
 *  1. 本文件不含任何品牌字面量。品牌名 / 图标 / 主题色 / 描述
 *     全部来自 GET /m/brand（核心仓 shared/brand.py 解析 static/brand/<profile>/）。
 *  2. UI 文案不含中英文硬编码，全部来自 /m/i18n/<locale>.json。
 *  3. 不引第三方库、不连 CDN —— PWA 要能离线启动，外链会让首屏变白。
 *  4. 对话状态存在本机（localStorage）。后端 /chat/stream 是无状态接口，
 *     上下文由前端把 history 一起带上去，所以「会话」天然属于这台设备。
 *
 * SSE 协议（agent_matrix/routes.py: chat_stream_sse）：
 *   data: {"type":"run_start","run_id":"..."}   ← 首个事件，取消要用它
 *   data: {"role":"assistant"}                  ← 角色标记，忽略
 *   data: "文本片段"                            ← **注意是 JSON 字符串，不是对象**
 *   data: {"type":"cancelled"}                  ← 被取消
 *   data: [DONE]                                ← 结束
 * 字符串帧必须先判 typeof，否则解析器会把正文当对象丢掉。
 *
 * 设备绑定（工单 P0）：
 *  本机只认**一台**桌面端。绑定信息（instance_id / device_token / 基址）由
 *  binding.js 维护；这里的每个 API 请求都经 apiFetch()，统一带上设备 token。
 *  401 = 绑定失效（被吊销 / 重装桌面端）→ 清绑定进配对页，不停在空白页；
 *  403 = 越权（token 不在 scope 白名单内）→ 只报错，**不清绑定**。
 * ============================================================ */

import {
  loadBinding, saveBinding, clearBinding, ensureKeypair, pairWithCode,
  handshake, normalizeBase,
} from './binding.js';
import {
  initTheme, applyTheme, themeMode, resolvedTheme, setBrandColor, onThemeChange,
} from './theme.js';
import { CONN, isOnlineState, resolveRoute, probeBase, isLanBase, createMachine } from './conn.js';
import { loadOverview, readSnapshot, bandIndex, normalizeRow, snapshotStat, clearSnapshot } from './overview.js';
import { clearLevel, localStats, usage as storageUsage } from './core/storage.js';
import { renderMarkdown, escapeHtml } from './ui/markdown.js';
import { renderSheetGrid } from './ui/sheet.js';

const APP_VERSION = '1.0.0';

/**
 * 垂直业务插件前缀。核心只认 /m/api/x/<插件名>/* 这条通用规则，
 * 换行业时只改这一个常量，核心与 nginx 均不动。
 */
const MOBILE_PLUGIN = '/m/api/x/stock_analysis';

const API = {
  brand: '/m/brand',
  i18n: (locale) => `/m/i18n/${encodeURIComponent(locale)}.json`,
  instance: '/m/instance',
  pairClaim: '/m/pair/claim',
  authChallenge: '/m/auth/challenge',
  authVerify: '/m/auth/verify',
  chatStream: '/admin/agent-matrix/chat/stream',
  chatCancel: '/admin/agent-matrix/agent/cancel',
  upload: '/admin/agent-matrix/files/upload',
  raw: '/admin/agent-matrix/files/raw',
  filesList: '/admin/agent-matrix/files/list',
  fileSheet: '/admin/agent-matrix/files/sheet',
  filePreviewPdf: '/admin/agent-matrix/files/preview/pdf',
  mailInbox: '/m/mail/inbox',
  mailRead: (uid) => `/m/mail/${encodeURIComponent(uid)}`,
  mailAttachment: (uid, name) => `/m/mail/attachment/${encodeURIComponent(uid)}/${encodeURIComponent(name)}`,
  asrInfo: '/m/asr/info',
  // 文档清单走 BFF：设备 token 只认 /m/api/*，不再直连 agent_matrix 端点。
  // 下载/预览仍是既有路径（scope 已放行），BFF 不代理二进制。
  documents: '/m/api/documents',
  watchlist: '/m/api/watchlist',
  jobs: '/m/api/analysis/jobs',
  artifacts: '/m/api/documents',
  // B2/B3/B4（工单 W-20261129-02）：个股详情、检索、K线
  // 垂直业务接口：一律走插件通用前缀 /m/api/x/<插件名>/*
  // 核心不认识 symbol/kline 等金融语义；换行业只换插件，核心与页面路径规则不变。
  search: (q) => `${MOBILE_PLUGIN}/search?q=${encodeURIComponent(q)}&limit=10`,
  watchAdd: `${MOBILE_PLUGIN}/watchlist`,
  stockBrief: (s) => `${MOBILE_PLUGIN}/stock/${encodeURIComponent(s)}/brief`,
  stockDetail: (s) => `${MOBILE_PLUGIN}/stock/${encodeURIComponent(s)}/detail`,
  kline: (s, period, limit) =>
    `${MOBILE_PLUGIN}/kline?symbol=${encodeURIComponent(s)}&period=${encodeURIComponent(period)}&limit=${limit}`,
  intraday: (s) => `${MOBILE_PLUGIN}/intraday?symbol=${encodeURIComponent(s)}&days=1`,
  kbDocs: (symbol) => `${MOBILE_PLUGIN}/kb/docs?limit=30${symbol ? `&symbol=${encodeURIComponent(symbol)}` : ''}`,
  kbSearch: (q, symbol) =>
    `${MOBILE_PLUGIN}/kb/search?q=${encodeURIComponent(q)}&top_k=8${symbol ? `&symbol=${encodeURIComponent(symbol)}` : ''}`,
  artifactText: (id) => `/admin/agent-matrix/api/deliverables/${encodeURIComponent(id)}/text`,
  artifactPreview: (id, fmt) => `/admin/agent-matrix/api/deliverables/${encodeURIComponent(id)}/preview/${encodeURIComponent(fmt)}`,
  artifactDownload: (id, fmt) => `/admin/agent-matrix/api/deliverables/${encodeURIComponent(id)}/download/${encodeURIComponent(fmt)}`,
  login: null, // 2026-11-29：移动端不再提供后台登录入口（见 gate-login 处理）
};

const STORAGE = {
  // 会话历史按 instance_id 分桶：重绑到另一台机器后看不到上一台的对话
  history: 'verorun.mobile.history.v2',
  historyLegacy: 'verorun.mobile.history.v1',
  locale: 'verorun.mobile.locale.v1',
};

const SUPPORTED_LOCALES = ['zh-CN', 'en-US'];
const MAX_HISTORY = 400;

/* 中性兜底：不是某个品牌的颜色，只保证接口异常时界面仍可用 */
const NEUTRAL_BRAND = {
  id: '',
  name: '',
  short_name: '',
  description: '',
  theme_color: '#334155',
  background_color: '#f6f7f8',
  icon_url: '',
  icons: {},
};

/* ---------------- DOM ---------------- */
const $ = (id) => document.getElementById(id);
const el = {
  boot: $('boot'),
  gate: $('gate'),
  app: $('app'),
  brandIcon: $('brand-icon'),
  brandName: $('brand-name'),
  brandDesc: $('brand-desc'),
  empty: $('empty'),
  emptyTitle: $('empty-title'),
  chips: $('chips'),
  thread: $('thread'),
  composer: $('composer'),
  input: $('input'),
  btnAttach: $('btn-attach'),
  btnMic: $('btn-mic'),
  fileInput: $('file-input'),
  attachStrip: $('attach-strip'),
  preview: $('preview'),
  previewTitle: $('preview-title'),
  previewBody: $('preview-body'),
  previewClose: $('preview-close'),
  previewDownload: $('preview-download'),
  artifacts: $('artifacts'),
  artifactsBody: $('artifacts-body'),
  artifactsClose: $('artifacts-close'),
  artifactsReload: $('artifacts-reload'),
  artifactsTitle: $('artifacts-title'),
  tabArtifacts: $('panel-tab-artifacts'),
  tabFiles: $('panel-tab-files'),
  tabMail: $('panel-tab-mail'),
  btnSend: $('btn-send'),
  btnStop: $('btn-stop'),
  connStrip: $('conn-strip'),
  connLabel: $('conn-label'),
  connRoute: $('conn-route'),
  connPanel: $('conn-panel'),
  connClose: $('conn-close'),
  connRetry: $('conn-retry'),
  diagRoute: $('diag-route'),
  diagLatency: $('diag-latency'),
  diagSync: $('diag-sync'),
  diagInstance: $('diag-instance'),
  diagBase: $('diag-base'),
  tabbar: $('tabbar'),
  homeHello: $('home-hello'),
  homeAsof: $('home-asof'),
  homeIndices: $('home-indices'),
  homeResearch: $('home-research'),
  homeUnread: $('home-unread'),
  homeUnreadText: $('home-unread-text'),
  homeWatch: $('home-watch'),
  watchAsOf: $('watch-asof'),
  watchList: $('watch-list'),
  watchQ: $('watch-q'),
  watchFilters: $('watch-filters'),
  analysisBack: $('analysis-back'),
  analysisSymbol: $('analysis-symbol'),
  analysisModes: $('analysis-modes'),
  analysisActive: $('analysis-active'),
  analysisHistory: $('analysis-history'),
  analysisRefresh: $('analysis-refresh'),
  docsBody: $('docs-body'),
  meName: $('me-name'),
  meSub: $('me-sub'),
  meAvatar: $('me-avatar'),
  meConnSub: $('me-conn-sub'),
  meConnVal: $('me-conn-val'),
  meVoiceVal: $('me-voice-val'),
  meVersion: $('me-version'),
  meStorageVal: $('me-storage-val'),
  mePageStorage: $('me-page-storage'),
  mePageDiag: $('me-page-diag'),
  mePageIndices: $('me-page-indices'),
  meIndicesSub: $('me-indices-sub'),
  indicesOptions: $('indices-options'),
  stHistorySub: $('st-history-sub'),
  stHistoryClear: $('st-history-clear'),
  stSnapSub: $('st-snap-sub'),
  stSnapClear: $('st-snap-clear'),
  stPrefsSub: $('st-prefs-sub'),
  stCleanLight: $('st-clean-light'),
  stCleanStandard: $('st-clean-standard'),
  stCleanDeep: $('st-clean-deep'),
  stUsageSub: $('st-usage-sub'),
  dgVersion: $('dg-version'),
  dgInstance: $('dg-instance'),
  dgConn: $('dg-conn'),
  dgDatasource: $('dg-datasource'),
  dgCopy: $('dg-copy'),
  themeSeg: $('theme-seg'),
  langSeg: $('lang-seg'),
  stockSheet: $('stock-sheet'),
  stockName: $('stock-name'),
  stockCode: $('stock-code'),
  stockPrice: $('stock-price'),
  stockChg: $('stock-chg'),
  stockBandName: $('stock-band-name'),
  stockConf: $('stock-conf'),
  stockBands: $('stock-bands'),
  stockMetrics: $('stock-metrics'),
  stockDrivers: $('stock-drivers'),
  stockClose: $('stock-close'),
  stockAsk: $('stock-ask'),
  chartTabs: $('chart-tabs'),
  stockChart: $('stock-chart'),
  stockChartWrap: $('stock-chart-wrap'),
  chartNote: $('chart-note'),
  stockJobs: $('stock-jobs'),
  stockDeep: $('stock-deep'),
  stockWatch: $('stock-watch'),
  watchResults: $('watch-results'),
  toast: $('toast'),
  insecure: $('insecure'),
  errorBar: $('error-bar'),
  errorText: $('error-text'),
  errorClose: $('error-close'),
  metaFavicon: $('meta-favicon'),
  metaAppleIcon: $('meta-apple-touch-icon'),
  pairAddr: $('pair-addr'),
  pair: $('pair'),
  pairForm: $('pair-form'),
  pairCode: $('pair-code'),
  pairName: $('pair-name'),
  pairSubmit: $('pair-submit'),
  purchaseBtn: $('btn-purchase'),
  pairNote: $('pair-note'),
  pairHint: $('pair-hint'),
  pairScan: $('pair-scan'),
  scan: $('scan'),
  scanVideo: $('scan-video'),
  scanClose: $('scan-close'),
  status: $('status'),
  statusTitle: $('status-title'),
  statusDesc: $('status-desc'),
  statusRetry: $('status-retry'),
  statusRepair: $('status-repair'),
};

/* ---------------- 运行时状态 ---------------- */
const runtime = {
  locale: 'zh-CN',
  dict: {},
  fallbackDict: {},
  brand: { ...NEUTRAL_BRAND },
  // 主 Agent 的显示名（由桌面端 /m/instance 下发，用户在桌面起的名字，如「金牛」）。
  // 空串时所有文案回退到中性「助手」，绝不写死 Athena / 任何品牌名。
  agentName: '',
  binding: null,        // 绑定记录（instance_id / device_token / base / home / relay）
  conn: createMachine(CONN.CONNECTING),
  online: false,        // 由 conn 派生：能发请求即 true（degraded 也算在线）
  view: 'home',
  history: [],          // [{ role:'user'|'assistant', content:string, attachments?:[] }]
  pending: [],          // 已上传、待随本条消息发出的附件
  uploading: 0,         // 正在上传的数量（>0 时禁用发送，避免半截附件）
  busy: false,
  runId: null,
  abort: null,
  streaming: null,      // { bubble, buffer, rafId }
  ov: null,             // 归一化后的 overview
  ovAt: 0,              // overview 数据时间
  ovStatus: 'idle',     // idle | loading | done
  ovError: '',          // '' | bff_missing | auth | network | bad_payload
  ovStale: false,
  watchRows: null,      // /m/api/watchlist 全量（首屏 overview 只带前 3 条）
  watchStatus: 'idle',  // idle | loading | done | missing | error
  watchFilter: 'all',   // all | up | mid | down
  watchQuery: '',       // 代码/名称搜索词
  jobs: null,           // /m/api/analysis/jobs 全量
  jobsStatus: 'idle',   // idle | loading | done | missing | error
  submitting: '',       // 正在提交的 mode，用来禁用卡片防连点
  stock: null,          // 当前打开详情的自选行
  chart: { period: 'daily', status: 'idle', periods: null }, // 图表态：档位 + 可用周期
  searchCtl: { timer: 0, seq: 0, last: '' },  // 自选远程检索防抖
  kb: { rows: null, status: 'idle', query: '' },
};

/** 「能不能发请求」：只有两个真在线态算；connecting 视为在线（避免一进来就禁用输入） */
function isOffline() {
  return runtime.conn.state === CONN.OFFLINE;
}

/* ============================================================
 * 请求封装：基址 + 设备 token
 *
 * 只有这一处决定「请求打到哪台机器、带什么凭据」。P1 的中转切换
 * 只改 runtime.binding.base，业务代码一行不用动。
 * ============================================================ */

function apiUrl(path) {
  const p = String(path || '');
  if (/^https?:\/\//i.test(p)) return p;   // 已经是绝对地址（withToken 的结果）不再拼基址
  const base = (runtime.binding && runtime.binding.base) || '';
  return base ? `${base.replace(/\/+$/, '')}${p}` : p;
}

function apiFetch(path, options) {
  const init = Object.assign({}, options || {});
  const headers = Object.assign({}, init.headers || {});
  if (runtime.binding && runtime.binding.device_token) {
    headers.Authorization = `Bearer ${runtime.binding.device_token}`;
  }
  init.headers = headers;
  init.cache = init.cache || 'no-store';
  // 2026-11-29 修复：/m/ 一律不带 cookie。以前同源请求保留 cookie，手机浏览器
  // 若残留管理员会话，就能用管理员权限调 agent-matrix 接口（越权）。移动端只认
  // 设备令牌（Authorization: Bearer）。
  init.credentials = 'omit';
  return fetch(apiUrl(path), init);
}

/* ============================================================
 * 基址选择：直连 → 中继 → 离线（工单 W-20261129-05，2026-11-29 裁决）
 *
 * 一台手机记两个地址：`home`（家里/局域网的直连源）与 `relay`（中转域名）。
 * 每次启动先探直连（同一 Wi-Fi 走局域网直连代理，最快），不通再探中继；
 * 都不通进 offline 态 —— **不静默连到别的实例**，也不把用户扔在空白页
 * （历史与产物仍可看）。
 *
 * 状态的唯一出口是 runtime.conn（五态机，见 conn.js）：
 * 界面、发送按钮、横幅、诊断卡全部订阅它，不各自维护 boolean。
 * ★ 探测与优先级（直连优先、中继兜底）统一实现在 conn.js 的
 *   probeBase / resolveRoute（勿在别处另起一套探测）。
 * ============================================================ */

/** 走通的基址记下来（地址缓存）；直连地址单独留一份，回家时兜底还在。
 *  注意：直连基址为空（同源安装）时不要覆盖 `home` —— 否则下次启动会拿
 *  空串当直连地址，把「上次真的用过的局域网地址」抹掉。 */
function persistRoute(binding, route) {
  const next = Object.assign({}, binding, { base: route.base, via: route.via });
  if (route.via === 'direct') {
    if (route.base) next.home = route.base;
  } else if (route.via === 'relay') {
    next.relay = route.base;
    if (binding.home) next.home = binding.home;
  }
  try { saveBinding(next); } catch (_) { /* 隐私模式：本次会话内存里生效即可 */ }
  return next;
}

/**
 * 探测一次并把结果写进状态机。
 * @returns {Promise<{ok:boolean, base:string, via:string, latency:number, degraded:boolean}>}
 */
async function detectRoute(opts = {}) {
  const binding = runtime.binding;
  if (!binding) {
    runtime.conn.transition(CONN.OFFLINE, { reason: 'no_binding' });
    return { ok: false, base: '', via: '', latency: 0, degraded: false };
  }
  if (!opts.quiet) runtime.conn.transition(CONN.CONNECTING, { reason: 'probe' });
  // 直连 700ms / 中继 1500ms（工单 W-20261129-05 §2.3）：同网时先探局域网代理，
  // 探不通再花更长的预算去探中继，避免直连失败把外网场景拖慢。
  const route = await resolveRoute(binding, {
    directTimeout: opts.directTimeout || 700,
    relayTimeout: opts.timeout || 1500,
  });
  if (route.ok) {
    runtime.binding = persistRoute(binding, route);
    runtime.online = true;
    const state = route.degraded
      ? CONN.DEGRADED
      : route.via === 'relay' ? CONN.RELAY : CONN.DIRECT;
    runtime.conn.transition(state, {
      via: route.via,
      base: route.base,
      latency: route.latency,
      instanceId: runtime.binding.instance_id || '',
      reason: route.degraded ? 'slow' : 'ok',
    });
  } else {
    runtime.online = false;
    runtime.conn.transition(CONN.OFFLINE, {
      via: '',
      base: (binding.home || binding.base || ''),
      latency: route.latency || 0,
      instanceId: binding.instance_id || '',
      reason: 'unreachable',
    });
  }
  return route;
}

/** 手动重探：地址变了才重载（握手/SSE 全按新基址重来），没变就地恢复。 */
async function retryConnection() {
  if (!runtime.binding) return false;
  if (el.connRetry) el.connRetry.disabled = true;
  if (el.connStrip) el.connStrip.dataset.busy = '1';
  const before = runtime.binding.base;
  try {
    const route = await detectRoute();
    if (!route.ok) {
      notify(t('conn.retryFail'));
      return false;
    }
    if (route.base !== before) {
      location.reload();
      return true;
    }
    notify(t('conn.retryOk'));
    refreshHome(true);
    return true;
  } finally {
    if (el.connRetry) el.connRetry.disabled = false;
    if (el.connStrip) delete el.connStrip.dataset.busy;
  }
}

/**
 * 当前走中继时，偷偷探一次局域网直连；通了就静默切回直连（工单 §2.3 自动切换）。
 *
 * 为什么不在切换时 location.reload()：正在流式输出的回答会被打断。这里只换
 * runtime.binding.base —— 已发出的 fetch 继续用旧基址收完，后续请求（下一轮
 * 对话、文件列表）立刻走局域网。中继兜底信息保留在 binding.relay 里不丢。
 *
 * @returns {Promise<boolean>} 是否发生了切换
 */
async function upgradeToDirect() {
  const b = runtime.binding;
  if (!b || !b.home || !b.relay) return false;
  if (runtime.conn.snapshot().via !== 'relay') return false;
  const out = await probeBase(b.home, b.instance_id, 700);
  if (!out.ok) return false;
  runtime.binding = persistRoute(b, { base: b.home, via: 'direct' });
  runtime.online = true;
  runtime.conn.transition(out.latency > 1500 ? CONN.DEGRADED : CONN.DIRECT, {
    via: 'direct',
    base: b.home,
    latency: out.latency || 0,
    instanceId: b.instance_id || '',
    reason: 'upgrade',
  });
  return true;
}

/* ============================================================
 * i18n
 * ============================================================ */

function pickLocale() {
  const fromQuery = new URLSearchParams(location.search).get('lang');
  if (fromQuery) {
    const norm = normalizeLocale(fromQuery);
    if (norm) return norm;
  }
  let stored = '';
  try { stored = localStorage.getItem(STORAGE.locale) || ''; } catch (_) {}
  if (stored) {
    const norm = normalizeLocale(stored);
    if (norm) return norm;
  }
  for (const tag of (navigator.languages || [navigator.language || ''])) {
    const norm = normalizeLocale(tag);
    if (norm) return norm;
  }
  return 'zh-CN';
}

/** 统一 locale 标签：内部只用 zh-CN / en-US（与桌面端 i18n 同口径）。 */
function normalizeLocale(tag) {
  if (!tag) return '';
  const low = String(tag).toLowerCase();
  if (low.startsWith('zh')) return 'zh-CN';
  if (low.startsWith('en')) return 'en-US';
  return '';
}

/**
 * 取语言包。canonical 是 en-US，但旧版壳（SW 缓存的 app.js）会请求 en.json，
 * 所以保留一个版本周期的回退读取，避免升级瞬间露出裸 key。
 */
async function loadDict(locale) {
  const tries = [locale];
  if (locale === 'en-US') tries.push('en');
  for (const name of tries) {
    try {
      const res = await fetch(API.i18n(name), { cache: 'no-cache' });
      if (!res.ok) continue;
      return await res.json();
    } catch (_) { /* 试下一个名字 */ }
  }
  return null;
}

async function initI18n() {
  runtime.locale = pickLocale();
  await loadLocaleDict(runtime.locale);
  document.documentElement.lang = runtime.locale;
}

async function loadLocaleDict(locale) {
  const other = locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  const [main, fallback] = await Promise.all([loadDict(locale), loadDict(other)]);
  runtime.dict = main || {};
  runtime.fallbackDict = fallback || (main ? runtime.dict : {});
}

/**
 * 兜底文案：i18n 字典取不到时（内核还在启动、静态资源 502）也要说人话。
 * 只放「没有字典也必须显示」的几句：状态页与最底线的错误提示。
 * 任何情况下都不允许把 key 本身（pair.reason.expired 这种）显示给用户。
 */
const BUILTIN_TEXT = {
  'status.connecting': '正在连接桌面端…',
  'status.connectingDetail': '电脑上的程序可能还在启动，一般半分钟内就好，请稍等。',
  'status.waitTitle': '正在等待桌面端',
  'status.waitDetail': '手机网络正常，但还没连到电脑上的塔卡投研。请确认电脑上的程序已经打开、手机与电脑连在同一个 Wi-Fi。程序打开后这里会自动连上，也可以点下面的按钮立即重试。',
  'status.retry': '立即重试',
  'status.repair': '重新配对',
  'error.generic': '出错了，请稍后重试。',
  'error.network': '网络中断，请检查连接。',
};

/**
 * 取文案。缺 key 时退到另一种语言，再退到内置兜底短文案，
 * 最后是空字符串 —— 绝不把 key 本身露给用户（不可诊断好过污染界面）。
 *
 * 插值统一 {{name}}；同时兼容旧的 {name}，让老语言包不必一次性改完。
 */
function t(key, vars) {
  const raw = runtime.dict[key] ?? runtime.fallbackDict[key] ?? BUILTIN_TEXT[key] ?? '';
  if (!vars) return raw;
  return String(raw)
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m)
    .replace(/\{(\w+)\}/g, (m, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m);
}

/** 文案里的 Agent 称呼：优先用桌面端配置的名字，缺失回退中性词。 */
function agentLabel() {
  return (runtime.agentName || '').trim() || t('agent.fallback');
}

/**
 * 取桌面端主 Agent 的显示名。
 * 只打 /m/instance（设备 token 的 scope 白名单允许），失败静默——
 * 名字拿不到不影响配对与对话，只是称呼回退为「助手」。
 */
async function loadAgentName() {
  try {
    const res = await apiFetch(API.instance, { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    const data = await res.json();
    const name = String((data && data.agent_name) || '').trim();
    if (!name || name === runtime.agentName) return;
    runtime.agentName = name;
    applyI18n();   // 已渲染的按钮/静态文案跟随更新
  } catch (_) { /* 静默：称呼不是关键路径 */ }
}

function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n, { agent: agentLabel() });
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    node.setAttribute('title', t(node.dataset.i18nTitle));
  });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((node) => {
    node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
  });
}

/** 切换语言：不重载页面，保留当前 Tab、滚动位置、草稿与任务进度。 */
async function setLocale(locale) {
  const next = normalizeLocale(locale) || 'zh-CN';
  if (next === runtime.locale) return;
  runtime.locale = next;
  try { localStorage.setItem(STORAGE.locale, next); } catch (_) { /* 隐私模式 */ }
  await loadLocaleDict(next);
  document.documentElement.lang = next;
  // 品牌名/副标题跟语言走：接口按 locale 返回，不在前端硬翻
  try {
    runtime.brand = await loadBrand(next);
    applyBrand();
  } catch (_) { /* 品牌刷新失败不该挡住切换 */ }
  applyI18n();
  repaint();
  notify(t('me.langChanged'));
}

/** 语言/主题切换后重绘所有动态节点（静态节点由 applyI18n 负责）。 */
function repaint() {
  renderChips();
  renderThread();
  renderHome();
  renderWatch();
  renderJobs();
  renderMe();
  renderDocsTab(true);
  updateConnUI(runtime.conn.snapshot());
  if (runtime.stock) openStock(runtime.stock);
}

/* ---------------- 轻提示 ---------------- */
let toastTimer = 0;
function notify(text) {
  if (!el.toast || !text) return;
  el.toast.textContent = text;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2000);
}

/* ============================================================
 * 品牌
 * ============================================================ */

async function loadBrand(locale) {
  try {
    const res = await fetch(`${API.brand}?locale=${encodeURIComponent(locale)}`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    const brand = { ...NEUTRAL_BRAND, ...data, icons: (data && data.icons) || {} };
    // 品牌名是专有名词：品牌多语言包常常只登记了中文，英文下会回落成小写的 id。
    // 这种情况下再取一次默认语言的名字，避免界面里出现「tarka」这种不像名字的串。
    // 描述不回落——英文界面里塞一句中文品牌描述比不显示更糟（applyBrand 会整行隐藏）。
    if (!brand.name || brand.name === brand.id) {
      try {
        const base = await (await fetch(API.brand, { cache: 'no-cache' })).json();
        if (base && base.name) {
          brand.name = base.name;
          brand.short_name = base.short_name || brand.short_name || base.name;
        }
      } catch (_) { /* 取不到就沿用 id，至少不是空的 */ }
    }
    return brand;
  } catch (_) {
    return { ...NEUTRAL_BRAND };
  }
}

/** 按背景亮度挑前景色，保证品牌色上的文字始终可读 */
function inkFor(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '#ffffff';
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return L > 0.55 ? '#101418' : '#ffffff';
}

function iconFor(size) {
  const icons = runtime.brand.icons || {};
  return icons[String(size)] || icons['512'] || icons['192'] || runtime.brand.icon_url || '';
}

function applyBrand() {
  const brand = runtime.brand;
  const name = brand.name || brand.short_name || '';
  const short = brand.short_name || name;

  document.title = name;
  setMeta('name', 'description', brand.description || '');
  setBrandColor(brand.theme_color || NEUTRAL_BRAND.theme_color);
  setMeta('name', 'apple-mobile-web-app-title', short);

  const icon192 = iconFor(192);
  const appleIcon = (brand.icons && brand.icons.apple_touch) || iconFor(512);
  if (icon192) el.metaFavicon.setAttribute('href', icon192);
  if (appleIcon) el.metaAppleIcon.setAttribute('href', appleIcon);

  if (icon192) {
    // 图标在 /static/ 下，不在 SW 作用域内；离线且没预热缓存时会 404。
    // 与其显示一个破图标，不如整个隐藏。
    el.brandIcon.addEventListener('error', () => el.brandIcon.classList.add('hidden'), { once: true });
    el.brandIcon.setAttribute('src', icon192);
  } else {
    el.brandIcon.classList.add('hidden');
  }

  el.brandName.textContent = name;
  el.brandDesc.textContent = brand.description || '';
  el.brandDesc.classList.toggle('hidden', !brand.description);

  const root = document.documentElement.style;
  root.setProperty('--brand', brand.theme_color || NEUTRAL_BRAND.theme_color);
  root.setProperty('--brand-ink', inkFor(brand.theme_color));
  // 只写 --bg-brand：--bg 由 CSS 决定（深色模式下必须是深色，不能被品牌浅色压掉）
  if (brand.background_color) root.setProperty('--bg-brand', brand.background_color);
  // 压在品牌背景上的文字色按背景亮度定：品牌深底 + 浅色系统时必须给亮字，
  // 否则配对页/空态/顶栏就是「深底深字」，用户看到的是一片空白。
  root.setProperty('--on-bg', inkFor(brand.background_color || NEUTRAL_BRAND.background_color));

  el.emptyTitle.textContent = t('empty.title');
  renderChips();
}

function setMeta(attr, key, value) {
  const node = document.querySelector(`meta[${attr}="${key}"]`);
  if (node) node.setAttribute('content', value);
}

function renderChips() {
  el.chips.textContent = '';
  ['empty.chip1', 'empty.chip2', 'empty.chip3'].forEach((key) => {
    const text = t(key);
    if (!text || text === key) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.textContent = text;
    btn.addEventListener('click', () => {
      el.input.value = text;
      autoGrow();
      syncSendState();
      submit();
    });
    el.chips.appendChild(btn);
  });
}

/* ============================================================
 * 会话状态
 * ============================================================ */

/** 会话历史的存储键：已绑定时带 instance_id，重绑后天然看不到上一台的对话。 */
function historyKey() {
  const iid = runtime.binding && runtime.binding.instance_id;
  return iid ? `${STORAGE.history}.${iid}` : STORAGE.history;
}

function loadHistory() {
  try {
    let raw = localStorage.getItem(historyKey());
    // 未绑定（管理员 cookie 旧路径）时兼容读一次 v1 历史，避免升级后掉对话
    if (!raw && !runtime.binding) raw = localStorage.getItem(STORAGE.historyLegacy);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
  } catch (_) {
    return [];
  }
}

let saveTimer = 0;
function saveHistory(immediate) {
  const write = () => {
    saveTimer = 0;
    try {
      const trimmed = runtime.history.slice(-MAX_HISTORY);
      localStorage.setItem(historyKey(), JSON.stringify(trimmed));
    } catch (_) { /* 隐私模式/超配额：不影响本次会话 */ }
  };
  if (immediate) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    write();
    return;
  }
  if (saveTimer) return;
  saveTimer = setTimeout(write, 400);
}

/* ============================================================
 * 渲染（消息气泡 / 文件 pills / markdown 已抽至 ui/markdown.js）
 * ============================================================ */

function nearBottom() {
  const t = el.thread;
  return t.scrollHeight - t.scrollTop - t.clientHeight < 90;
}

function scrollToBottom(smooth) {
  el.thread.scrollTo({ top: el.thread.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function hideEmpty() {
  if (el.empty) el.empty.classList.add('hidden');
}

function showEmpty() {
  if (el.empty) el.empty.classList.remove('hidden');
}

function appendMessage(role, text, attachments) {
  hideEmpty();
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  wrap.appendChild(bubble);
  el.thread.appendChild(wrap);

  if (role === 'user') {
    if (attachments && attachments.length) bubble.appendChild(renderFilePills(attachments));
    if (text) {
      const textNode = document.createElement('span');
      textNode.textContent = text;
      bubble.appendChild(textNode);
    }
  } else {
    bubble.innerHTML = renderMarkdown(text);
  }
  return bubble;
}

/** 用户气泡里的附件：点一下就地预览，不跳页（移动端跳页会丢会话） */
function renderFilePills(attachments) {
  const box = document.createElement('div');
  box.className = 'files';
  attachments.forEach((file) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-pill';
    btn.innerHTML = `${iconSvg('file')}<span class="fname"></span>`;
    btn.querySelector('.fname').textContent = file.name;
    btn.addEventListener('click', () => openPreview(file.rel_path, file.name));
    box.appendChild(btn);
  });
  return box;
}

function iconSvg(name) {
  if (name === 'file') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
      + ' stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path>'
      + '<path d="M14 3v5h5"></path></svg>';
  }
  return '';
}

function appendThinking() {
  hideEmpty();
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-assistant';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
  wrap.appendChild(bubble);
  el.thread.appendChild(wrap);
  return bubble;
}

function renderThread() {
  el.thread.querySelectorAll('.msg').forEach((n) => n.remove());
  if (!runtime.history.length) { showEmpty(); return; }
  hideEmpty();
  runtime.history.forEach((msg) => appendMessage(msg.role, msg.content, msg.attachments));
  scrollToBottom(false);
}

/* ============================================================
 * 错误提示
 *
 * 红线（2026-11-25 用户裁决）：界面上永不出现技术细节 ——
 * 没有 HTTP 状态码、没有 [snake_case] 代号、没有英文异常原文、
 * 没有端口号和文件名。这些只进控制台（开发者/远程排查用）。
 * ============================================================ */

/**
 * 把任意来源的字符串收敛成「能给人看」的一句话。
 *
 * 判据：中文界面里，一句面向用户的话必然含中文。凡是纯 ASCII 的
 * （Failed to fetch / HTTP 502 / signature verification failed /
 * [timeout] / net::ERR_CONNECTION_REFUSED …）一律换成通用人话。
 * 这条规则故意粗暴：宁可退化成「请稍后重试」，也不要把内部实现
 * 摊到用户面前让人猜。
 */
/**
 * HTTP 状态 → 人话。服务端返回的 detail 一律不用：那里可能是英文异常、
 * 堆栈首行或插件内部代号，摊到界面上就是「令人费解」的来源。
 */
function httpErrorText(status) {
  if (status === 401) return t('error.auth');
  if (status === 403) return t('error.scope');
  if (status === 429) return t('error.busy');
  if (status >= 500) return t('error.server');
  return t('error.generic');
}

function humanize(text, fallbackKey) {
  const s = String(text == null ? '' : text).trim();
  if (s && /[\u4e00-\u9fa5]/.test(s) && !/HTTP\s*\d{3}/i.test(s)) return s;
  return t(fallbackKey || 'error.generic');
}

function showError(text) {
  // el 可能缺失（旧版 HTML 配新版 JS 的缓存错位）：这种情况下宁可静默，
  // 也不能因为一个 null 让整个启动流程崩在这里。
  if (!el.errorBar || !el.errorText) return;
  el.errorText.textContent = humanize(text, 'error.generic');
  el.errorBar.classList.remove('hidden');
}

function hideError() {
  if (el.errorBar) el.errorBar.classList.add('hidden');
}

/* ============================================================
 * 发送 / 流式接收
 * ============================================================ */

function syncSendState() {
  const hasText = el.input.value.trim().length > 0;
  // 只有附件没有文字也能发（后端要求 message 非空，提交时补一句占位文案）
  const canSend = (hasText || runtime.pending.length > 0) && runtime.uploading === 0;
  // 断连（桌面端不可达）时禁止发送：点了也只会得到一个难看的网络错误。
  // degraded 仍允许发送——慢不等于不能发。
  el.btnSend.disabled = runtime.busy || !canSend || isOffline();
  el.btnStop.classList.toggle('hidden', !runtime.busy);
  el.btnSend.classList.toggle('hidden', runtime.busy);
  el.btnAttach.disabled = runtime.busy;
}

function setBusy(busy) {
  runtime.busy = busy;
  syncSendState();
}

async function submit() {
  const typed = el.input.value.trim();
  const files = runtime.pending.slice();
  if ((!typed && !files.length) || runtime.busy || runtime.uploading > 0) return;

  // 后端要求 message 非空；只有附件时给一句占位，别让对话变成空消息
  const text = typed || t('attach.onlyFiles');

  hideError();
  el.input.value = '';
  autoGrow();
  clearPending();
  syncSendState();

  const attachments = files.map((f) => ({ rel_path: f.rel_path, name: f.name, kind: f.kind }));
  runtime.history.push({ role: 'user', content: text, attachments });
  appendMessage('user', text, attachments);
  scrollToBottom(true);

  const priorTurns = runtime.history.slice(0, -1);
  const bubble = appendThinking();
  scrollToBottom(true);

  const target = { bubble, buffer: '', rafId: 0, started: false };
  runtime.streaming = target;
  runtime.history.push({ role: 'assistant', content: '' });
  const assistantRecord = runtime.history[runtime.history.length - 1];

  setBusy(true);
  runtime.abort = new AbortController();

  const paint = () => {
    target.rafId = 0;
    if (!target.started) {
      target.started = true;
      bubble.innerHTML = '';
      bubble.classList.add('streaming');
    }
    const stick = nearBottom();
    bubble.innerHTML = renderMarkdown(target.buffer);
    if (stick) scrollToBottom(false);
  };
  const schedulePaint = () => {
    if (target.rafId) return;
    target.rafId = requestAnimationFrame(paint);
  };

  let finished = false;
  try {
    const res = await apiFetch(API.chatStream, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      // attachments 只传 rel_path：正文由桌面端从工作区自己读，
      // 手机端不解析、不解释，也不把文件内容塞进请求体。
      body: JSON.stringify({ message: text, history: priorTurns, attachments }),
      signal: runtime.abort.signal,
    });

    if (res.status === 401) {
      handleAuthFailure();
      return;
    }
    if (res.status === 403) {
      showError(t('error.scope'));
      return;
    }
    if (!res.ok || !res.body) {
      // 不读服务端 detail：可能含英文异常/内部代号，见 httpErrorText 注释
      const e = new Error('http');
      e.friendly = httpErrorText(res.status);
      throw e;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });

      // SSE 以空行分帧；保留最后一段可能不完整的数据
      let cut;
      while ((cut = pending.indexOf('\n\n')) !== -1) {
        const frame = pending.slice(0, cut);
        pending = pending.slice(cut + 2);
        const outcome = handleFrame(frame, target);
        if (outcome === 'done') { finished = true; break; }
        if (outcome === 'cancelled') { finished = true; break; }
      }
      if (finished) break;
      schedulePaint();
    }

    if (!finished && pending.trim()) handleFrame(pending, target);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // 用户主动停止：内容保留，不当成错误
    } else if (!navigator.onLine) {
      showError(t('error.network'));
    } else if (err && err.friendly) {
      showError(err.friendly);
    } else {
      // 兜底一律通用文案：网络异常原文（Failed to fetch 之类）没有行动价值
      console.warn('[chat] stream failed', err && (err.message || err));
      showError(t('error.generic'));
    }
  } finally {
    if (target.rafId) { cancelAnimationFrame(target.rafId); target.rafId = 0; }
    paint();

    bubble.classList.remove('streaming');
    if (target.started) {
      if (!target.buffer.trim()) {
        bubble.innerHTML = `<span class="bubble-note">${escapeHtml(t('error.empty'))}</span>`;
      }
    } else {
      bubble.innerHTML = `<span class="bubble-note">${escapeHtml(t('error.generic'))}</span>`;
    }

    assistantRecord.content = target.buffer;
    // 空回答不留残骸，避免下次上下文里出现空 assistant 消息
    if (!assistantRecord.content.trim()) runtime.history.pop();

    runtime.streaming = null;
    runtime.runId = null;
    runtime.abort = null;
    setBusy(false);
    saveHistory(true);

    // 这一轮桌面端可能生成了文件；有就在气泡下面挂入口（不阻塞 UI）
    if (assistantRecord.content.trim()) announceNewArtifacts(bubble);
  }
}

/**
 * 处理单个 SSE 帧。返回 'done' / 'cancelled' 表示流应结束。
 * 关键点：文本帧是 JSON **字符串**，必须先判类型。
 */
function handleFrame(frame, target) {
  const lines = frame.split('\n');
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') return 'done';

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch (_) {
      parsed = payload;
    }

    if (typeof parsed === 'string') {
      target.buffer += parsed;
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;

    if (parsed.type === 'run_start') {
      runtime.runId = parsed.run_id || null;
      continue;
    }
    if (parsed.type === 'cancelled') {
      showError(t('notice.stopped'));
      return 'cancelled';
    }
    if (parsed.type === 'error') {
      // 后端可能把插件异常原文塞进 message：只放行含中文的（我们自己写的），
      // 其余收敛成通用句，细节进控制台。
      if (!/[\u4e00-\u9fa5]/.test(String(parsed.message || ''))) {
        console.warn('[chat] server error frame', parsed.message);
      }
      showError(humanize(parsed.message, 'error.generic'));
      continue;
    }
    // {"role":"assistant"} 之类的标记帧：忽略
  }
  return 'continue';
}

async function stop() {
  const runId = runtime.runId;
  if (runId) {
    try {
      await apiFetch(API.chatCancel, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run_id: runId }),
      });
    } catch (_) { /* 取消失败也要断流，避免前端一直转 */ }
  }
  if (runtime.abort) runtime.abort.abort();
}

/* ============================================================
 * 附件：上传即「投递」
 *
 * 文件落到桌面工作区 outputs/inbox/，随消息只带一个 rel_path。
 * 手机端不解析正文、不做 OCR、不调多模态——那是桌面端 Agent 的活。
 * 手机这边只负责：传上去、显示在气泡里、点开能看。
 * ============================================================ */

const MAX_UPLOAD = 25 * 1024 * 1024;   // 与后端 MAX_WORKSPACE_UPLOAD 对齐

async function handlePickedFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  hideError();
  for (const file of files) {
    if (file.size > MAX_UPLOAD) {
      showError(t('attach.tooLarge', { name: file.name }));
      continue;
    }
    const item = {
      id: `f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: file.name,
      size: file.size,
      kind: '',
      rel_path: '',
      state: 'uploading',
      thumb: file.type.startsWith('image/') ? URL.createObjectURL(file) : '',
      file,
    };
    runtime.pending.push(item);
    renderPending();
    runtime.uploading += 1;
    syncSendState();
    await uploadOne(item);
    runtime.uploading -= 1;
    syncSendState();
  }
}

async function uploadOne(item) {
  const form = new FormData();
  form.append('file', item.file, item.name);
  try {
    const res = await apiFetch(API.upload, { method: 'POST', body: form });
    if (res.status === 401) {
      handleAuthFailure();
      throw new Error('auth');
    }
    if (res.status === 403) {
      showError(t('error.scope'));
      throw new Error('scope');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.success) {
      throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    }
    const payload = data.data || {};
    item.rel_path = payload.rel_path || '';
    item.kind = payload.kind || '';
    item.state = item.rel_path ? 'ready' : 'failed';
  } catch (err) {
    item.state = 'failed';
    if (err && err.message !== 'auth' && err.message !== 'scope') {
      showError(t('attach.failed', { name: item.name }));
    }
  } finally {
    item.file = null;
    renderPending();
  }
}

function renderPending() {
  const strip = el.attachStrip;
  strip.textContent = '';
  if (!runtime.pending.length) {
    strip.classList.add('hidden');
    return;
  }
  strip.classList.remove('hidden');
  runtime.pending.forEach((item) => {
    const chip = document.createElement('div');
    chip.className = `attach-chip ${item.state}`;
    if (item.thumb) {
      const img = document.createElement('img');
      img.className = 'thumb';
      img.src = item.thumb;
      img.alt = '';
      chip.appendChild(img);
    }
    const name = document.createElement('span');
    name.className = 'fname';
    name.textContent = item.state === 'uploading' ? `${item.name} · ${t('attach.uploading')}` : item.name;
    chip.appendChild(name);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'x';
    x.textContent = '×';
    x.setAttribute('aria-label', t('attach.remove'));
    x.addEventListener('click', () => {
      runtime.pending = runtime.pending.filter((f) => f.id !== item.id);
      if (item.thumb) URL.revokeObjectURL(item.thumb);
      renderPending();
      syncSendState();
    });
    chip.appendChild(x);
    strip.appendChild(chip);
  });
}

function clearPending() {
  runtime.pending.forEach((f) => { if (f.thumb) URL.revokeObjectURL(f.thumb); });
  runtime.pending = [];
  renderPending();
}

/* ============================================================
 * 预览
 *
 * 服务端只把原始字节发回来（/files/raw），不做任何转换：
 *   md / 纯文本 → 本地渲染（复用对话里的 renderMarkdown）
 *   html        → iframe，且**不带 allow-same-origin**
 *   pdf         → iframe（iOS 原生渲染；Android 部分机型会走下载）
 *   图片        → <img>
 *   其余        → 只给下载
 * ============================================================ */

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
const TEXT_EXT = new Set([
  'md', 'markdown', 'txt', 'text', 'csv', 'json', 'log', 'yml', 'yaml', 'xml', 'sql',
  'py', 'js', 'ts', 'tsx', 'jsx', 'css', 'sh', 'ps1', 'toml', 'ini', 'conf',
]);

function extOf(name) {
  const i = String(name || '').lastIndexOf('.');
  return i < 0 ? '' : String(name).slice(i + 1).toLowerCase();
}

/**
 * 给「浏览器自己发起的请求」补 token。
 *
 * iframe / img / <a download> 由浏览器直接取字节，没法加 Authorization 头，
 * 只能把 token 放进 query（服务端仅对 GET 认这个参数）。这是 P0 的已知
 * 取舍：只对 GET 生效、scope 不变，token 会上 nginx access_log —— 真机
 * 部署时 access_log 应排除 /admin/agent-matrix/ 的记录（记入风险清单）。
 */
function withToken(url) {
  const token = (runtime.binding && runtime.binding.device_token) || '';
  if (!token) return apiUrl(url);
  const full = apiUrl(url);
  return `${full}${full.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

function rawUrl(relPath, download) {
  return withToken(`${API.raw}?rel_path=${encodeURIComponent(relPath)}${download ? '&download=1' : ''}`);
}

function previewNote(text) {
  el.previewBody.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'preview-note';
  note.textContent = text;
  el.previewBody.appendChild(note);
}

async function openPreview(relPath, name) {
  if (!relPath) return;
  const ext = extOf(name);
  el.previewTitle.textContent = name || '';
  el.previewDownload.classList.remove('hidden');
  el.previewDownload.setAttribute('href', rawUrl(relPath, true));
  el.previewDownload.setAttribute('download', name || 'file');
  el.preview.classList.remove('hidden');
  previewNote(t('preview.loading'));

  if (ext === 'html' || ext === 'htm') {
    const frame = document.createElement('iframe');
    // 不给 allow-same-origin：脚本照跑，但读不到本站 cookie / storage
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.src = rawUrl(relPath, false);
    el.previewBody.innerHTML = '';
    el.previewBody.appendChild(frame);
    return;
  }

  if (ext === 'pdf') {
    const frame = document.createElement('iframe');
    frame.src = rawUrl(relPath, false);
    el.previewBody.innerHTML = '';
    el.previewBody.appendChild(frame);
    return;
  }

  if (IMAGE_EXT.has(ext)) {
    const img = document.createElement('img');
    img.alt = name || '';
    img.src = rawUrl(relPath, false);
    img.addEventListener('error', () => previewNote(t('preview.failed')));
    el.previewBody.innerHTML = '';
    el.previewBody.appendChild(img);
    return;
  }

  if (ext === 'xlsx' || ext === 'xlsm') {
    // 与产物表格同一套读法（公式取缓存值、合并单元格、列宽），不经 LibreOffice
    try {
      const res = await apiFetch(`${API.fileSheet}?rel_path=${encodeURIComponent(relPath)}`);
      if (res.status === 401) { handleAuthFailure(); return; }
      if (!res.ok) { previewNote(t('preview.failed')); return; }
      const data = await res.json();
      const doc = document.createElement('div');
      doc.className = 'doc';
      doc.appendChild(renderSheetGrid((data && data.data) || {}, t));
      el.previewBody.innerHTML = '';
      el.previewBody.appendChild(doc);
    } catch (_) {
      previewNote(t('preview.failed'));
    }
    return;
  }

  if (ext === 'pptx') {
    // 与产物 pptx 同一条 LibreOffice 管道：200 给 PDF、202 轮询、503 只给下载。
    // 轮询上限 180s：soffice 冷启实测可达 79s，60s 会误判失败。
    const url = withToken(`${API.filePreviewPdf}?rel_path=${encodeURIComponent(relPath)}`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      let status = 0;
      try {
        const res = await apiFetch(url, { method: 'HEAD' });
        status = res.status;
      } catch (_) {
        status = 0;
      }
      if (status === 200) {
        const frame = document.createElement('iframe');
        frame.src = url;
        el.previewBody.innerHTML = '';
        el.previewBody.appendChild(frame);
        return;
      }
      if (status === 202) {
        previewNote(t('artifacts.converting'));
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      previewNote(t('preview.unsupported'));
      return;
    }
    previewNote(t('artifacts.converting'));
    return;
  }

  if (TEXT_EXT.has(ext)) {
    try {
      const res = await apiFetch(rawUrl(relPath, false));
      if (res.status === 401) { handleAuthFailure(); return; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const doc = document.createElement('div');
      doc.className = 'doc';
      if (ext === 'md' || ext === 'markdown') {
        doc.innerHTML = renderMarkdown(text);
      } else {
        const pre = document.createElement('pre');
        pre.textContent = text;
        doc.appendChild(pre);
      }
      el.previewBody.innerHTML = '';
      el.previewBody.appendChild(doc);
    } catch (_) {
      previewNote(t('preview.failed'));
    }
    return;
  }

  previewNote(t('preview.unsupported'));
}

function closePreview() {
  el.preview.classList.add('hidden');
  // 清空 body：iframe 不停下来会继续跑脚本 / 拉资源
  el.previewBody.innerHTML = '';
}

/* ============================================================
 * 语音输入：本地 Vosk（WASM）
 *
 * 完全不联网、不调大模型：43MB 中文小模型在浏览器里本地推理，
 * 出的是逐字文本，直接填进输入框——它只是个「输入法」，不参与理解。
 *
 * 引擎与模型由服务端 /m/asr/info 告知（不写死文件名）：
 * 服务端没准备好 → ready=false → 按钮直接不显示，而不是点了才报错。
 * 首次使用要下 43MB，之后由 SW 缓存，离线也能用。
 * ============================================================ */

const ASR = {
  ready: false,
  engine: '',
  modelUrl: '',
  model: null,
  loading: null,
  // 流式识别期间的运行时对象（AudioContext / 节点 / 识别器）
  ctx: null,
  src: null,
  proc: null,
  rec: null,
  stream: null,
  recording: false,
  busy: false,
  cancelled: false,
  // 文本：final 是已定稿，partial 是识别器还在改的尾巴
  finalText: '',
  partial: '',
  // 计时 / 波形
  startedAt: 0,
  tickId: 0,
  rafId: 0,
  levels: [],
};

async function initAsr() {
  try {
    const res = await fetch(API.asrInfo, { credentials: 'same-origin', cache: 'no-cache' });
    if (!res.ok) return;
    const info = await res.json();
    if (!info || !info.ready || !info.engine || !info.model) return;
    ASR.ready = true;
    ASR.engine = info.engine;
    ASR.modelUrl = info.model;
    el.btnMic.classList.remove('hidden');
  } catch (_) { /* 拿不到就静默不显示，不影响其它功能 */ }
}

function loadEngine() {
  if (window.Vosk) return Promise.resolve(window.Vosk);
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = ASR.engine;
    tag.async = true;
    tag.onload = () => (window.Vosk ? resolve(window.Vosk) : reject(new Error('engine unavailable')));
    tag.onerror = () => reject(new Error('engine load failed'));
    document.head.appendChild(tag);
  });
}

function ensureModel() {
  if (ASR.model) return Promise.resolve(ASR.model);
  if (ASR.loading) return ASR.loading;
  ASR.loading = (async () => {
    const Vosk = await loadEngine();
    ASR.model = await Vosk.createModel(ASR.modelUrl);
    return ASR.model;
  })();
  ASR.loading.catch(() => {}).finally(() => { ASR.loading = null; });
  return ASR.loading;
}

/* ---------- 听写态 DOM ---------- */
const dic = {
  root: $('dictation'),
  status: $('dic-status'),
  text: $('dic-text'),
  timer: $('dic-timer'),
  wave: $('dic-wave'),
  dot: $('dic-dot'),
  done: $('dic-done'),
  cancel: $('dic-cancel'),
};

function openDictation() {
  ASR.finalText = '';
  ASR.partial = '';
  ASR.cancelled = false;
  ASR.levels = new Array(48).fill(0);
  ASR.flushResolve = null;
  dic.text.innerHTML = '';
  dic.timer.textContent = '0:00';
  dic.status.textContent = t('dictation.preparing');
  dic.dot.classList.remove('hidden');
  dic.done.disabled = true;
  dic.root.classList.remove('hidden');
}

function closeDictation() {
  dic.root.classList.add('hidden');
  dic.dot.classList.add('hidden');
  if (ASR.tickId) { clearInterval(ASR.tickId); ASR.tickId = 0; }
  if (ASR.rafId) { cancelAnimationFrame(ASR.rafId); ASR.rafId = 0; }
}

function renderDictationText() {
  const bits = [];
  if (ASR.finalText) bits.push(`<span class="fin">${escapeHtml(ASR.finalText)}</span>`);
  if (ASR.partial) bits.push(`<span class="partial">${escapeHtml(ASR.partial)}</span>`);
  if (!bits.length) bits.push(`<span class="ph">${escapeHtml(t('dictation.placeholder'))}</span>`);
  dic.text.innerHTML = bits.join(' ');
  dic.text.scrollTop = dic.text.scrollHeight;
}

function tickTimer() {
  const sec = Math.floor((Date.now() - ASR.startedAt) / 1000);
  dic.timer.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/* ---------- 波形：每块音频算一次 RMS，画成左右滚动的柱 ---------- */
function pushLevel(v) {
  ASR.levels.push(v);
  if (ASR.levels.length > 48) ASR.levels.shift();
}

function drawWave() {
  const cvs = dic.wave;
  const dpr = window.devicePixelRatio || 1;
  const w = cvs.clientWidth;
  const h = cvs.clientHeight;
  if (!w || !h) { ASR.rafId = requestAnimationFrame(drawWave); return; }
  if (cvs.width !== Math.round(w * dpr) || cvs.height !== Math.round(h * dpr)) {
    cvs.width = Math.round(w * dpr);
    cvs.height = Math.round(h * dpr);
  }
  const g = cvs.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.fillStyle = getComputedStyle(cvs).color || '#0af';

  const n = ASR.levels.length;
  const gap = 3;
  const bw = Math.max(2, (w - gap * (n - 1)) / n);
  const mid = h / 2;
  for (let i = 0; i < n; i += 1) {
    // 归一化时留一点上限，避免偶发爆音把整条波形压扁
    const lv = Math.min(1, ASR.levels[i] * 6);
    const bh = Math.max(2, lv * (h - 8));
    const x = i * (bw + gap);
    const y = mid - bh / 2;
    g.globalAlpha = 0.35 + 0.65 * (i / n);
    g.beginPath();
    if (g.roundRect) g.roundRect(x, y, bw, bh, bw / 2);
    else g.rect(x, y, bw, bh);
    g.fill();
  }
  g.globalAlpha = 1;
  ASR.rafId = requestAnimationFrame(drawWave);
}

async function toggleMic() {
  if (ASR.busy || ASR.recording) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(t('voice.unsupported'));
    return;
  }
  ASR.busy = true;
  openDictation();
  let stream = null;
  try {
    // 先要权限：被拒立刻失败，别为了一个没授权的操作先下 43MB
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    ASR.stream = stream;
    if (!ASR.model) {
      dic.status.textContent = t('voice.loading');
      await ensureModel();
    }
    // 模型可能要下 43MB。这期间用户随时可能点取消：此时流已经拿到，
    // 若还往下走就会用一条已停止的轨道去建音频图，白白报错。
    if (ASR.cancelled) return;
    dic.done.disabled = false;
    startStreaming(stream);
  } catch (err) {
    if (stream) stream.getTracks().forEach((track) => track.stop());
    ASR.stream = null;
    closeDictation();
    if (err && err.name === 'NotAllowedError') showError(t('voice.denied'));
    else {
      console.error('[voice] start failed:', err);
      showError(t('voice.failed'));
    }
  } finally {
    ASR.busy = false;
  }
}

/* 线性重采样：万一浏览器不认 16k 的 AudioContext，就在喂给 Vosk 前自己降到 16k */
function resample16k(input, rate) {
  if (rate === 16000) return input;
  const ratio = rate / 16000;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

function startStreaming(stream) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) throw new Error('no AudioContext');
  // 尽量直接要 16k：采集侧重采样比自己算准，算不准就退回手工降采样
  const ctx = new Ctx({ sampleRate: 16000 });
  const rate = ctx.sampleRate || 16000;
  const src = ctx.createMediaStreamSource(stream);
  // ScriptProcessor 虽已废弃，但仍是 Android Chrome / iOS Safari 上唯一稳定的流式入口
  const proc = ctx.createScriptProcessor(1024, 1, 1);
  const recognizer = new ASR.model.KaldiRecognizer(16000);

  recognizer.on('result', (msg) => {
    const piece = String((msg && msg.result && msg.result.text) || '').trim();
    if (piece) {
      ASR.finalText = ASR.finalText ? `${ASR.finalText} ${piece}` : piece;
      ASR.partial = '';
      renderDictationText();
    }
    // 收尾时 retrieveFinalResult() 会把尾巴从 result 事件吐出来，这里放行
    if (ASR.flushResolve) { const done = ASR.flushResolve; ASR.flushResolve = null; done(); }
  });
  recognizer.on('partialresult', (msg) => {
    ASR.partial = String((msg && msg.result && msg.result.partial) || '').trim();
    renderDictationText();
  });

  proc.onaudioprocess = (ev) => {
    if (!ASR.recording) return;
    const ch = ev.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < ch.length; i += 1) sum += ch[i] * ch[i];
    pushLevel(Math.sqrt(sum / ch.length));
    try {
      const pcm = resample16k(ch, rate);
      const buf = new AudioBuffer({ length: pcm.length, sampleRate: 16000, numberOfChannels: 1 });
      buf.copyToChannel(pcm, 0);
      recognizer.acceptWaveform(buf);
    } catch (err) {
      // 单块失败不该中断整段听写，留在控制台即可
      console.error('[voice] acceptWaveform failed:', err);
    }
  };

  src.connect(proc);
  // 必须接到 destination，ScriptProcessor 才会被驱动；输出的是静音，不会外放
  proc.connect(ctx.destination);

  Object.assign(ASR, { ctx, src, proc, rec: recognizer, recording: true });
  ASR.startedAt = Date.now();
  ASR.tickId = setInterval(tickTimer, 500);
  ASR.rafId = requestAnimationFrame(drawWave);
  dic.status.textContent = t('dictation.listening');
  renderDictationText();
}

function teardownAudio() {
  ASR.recording = false;
  try { if (ASR.proc) ASR.proc.disconnect(); } catch (_) {}
  try { if (ASR.src) ASR.src.disconnect(); } catch (_) {}
  try { if (ASR.stream) ASR.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  ASR.proc = null;
  ASR.src = null;
  ASR.stream = null;
}

function disposeRecognizer() {
  try { if (ASR.rec) ASR.rec.remove(); } catch (_) {}
  ASR.rec = null;
  const ctx = ASR.ctx;
  ASR.ctx = null;
  if (ctx) { try { ctx.close(); } catch (_) {} }
}

/* 收尾：把还在缓冲区里的音频定稿。最多等 1.2 秒，等不到就用已有文本 */
function flushRecognizer() {
  return new Promise((resolve) => {
    const rec = ASR.rec;
    if (!rec) { resolve(); return; }
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    ASR.flushResolve = done;
    setTimeout(done, 1200);
    try { rec.retrieveFinalResult(); } catch (_) { done(); }
  });
}

async function finishDictation() {
  if (!ASR.recording) return;
  dic.done.disabled = true;
  teardownAudio();
  dic.status.textContent = t('dictation.finishing');
  await flushRecognizer();
  disposeRecognizer();
  let text = ASR.finalText.trim();
  if (!text) text = ASR.partial.trim();
  closeDictation();
  if (text) insertText(text);
  else showError(t('voice.empty'));
}

function cancelDictation() {
  ASR.cancelled = true;
  // 无条件释放：模型还在下载时点取消，recording 仍是 false，但麦克风已经开着
  teardownAudio();
  disposeRecognizer();
  ASR.finalText = '';
  ASR.partial = '';
  closeDictation();
}

/* 旧的「录完整段再转写」路径已移除：
 * 它要等 MediaRecorder 停止、再 decodeAudioData → OfflineAudioContext 重采样，
 * 用户按完到出字之间有 1~3 秒空窗，且整段录完才知道识别失败。
 * 现在改为 ScriptProcessor 分块喂 KaldiRecognizer，partialresult 边听边出字。 */

function insertText(text) {
  const current = el.input.value;
  // 中英文混排：中文直接接，英文/数字之间补空格
  const needsSpace = current && !/[\s\n]$/.test(current) && /[A-Za-z0-9]$/.test(current);
  el.input.value = current + (needsSpace ? ' ' : '') + text;
  autoGrow();
  syncSendState();
  el.input.focus();
}


/* ============================================================
 * 产物浏览
 *
 * 桌面端 Agent 在对话里生成的东西（研报 md / 表格 xlsx / 幻灯 pptx）登记在
 * /api/deliverables。手机端只做「看」：列表、正文、转好的 PDF 预览、下载。
 *
 * 三种预览形态由后端决定，前端不猜：
 *   md          → /text 拿正文，本地渲染
 *   xlsx / pptx → /preview/<fmt> 后端转 PDF：200 好、202 转着呢、503 转不了
 * ============================================================ */

const ARTIFACTS = { items: [], seen: new Set(), loaded: false };

async function fetchArtifacts() {
  try {
    const res = await apiFetch(API.artifacts);
    if (res.status === 401) { handleAuthFailure(); return null; }
    if (!res.ok) return null;
    const data = await res.json();
    const items = (data && data.data && data.data.items) || [];
    ARTIFACTS.items = items;
    ARTIFACTS.loaded = true;
    return items;
  } catch (_) {
    return null;
  }
}

/** 首屏把已有产物全部标记为「见过」，否则第一次进对话会把历史产物当成新生成的 */
async function primeArtifacts() {
  const items = await fetchArtifacts();
  if (items) items.forEach((it) => ARTIFACTS.seen.add(it.id));
}

function artifactFormats(item) {
  return (item.available_formats && item.available_formats.length
    ? item.available_formats
    : item.formats || []);
}

function artifactDate(item) {
  const raw = String(item.created_at || '');
  return raw ? raw.replace('T', ' ').slice(0, 16) : '';
}

function artifactIconSvg(fmt) {
  const common = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
  if (fmt === 'xlsx') {
    return `<svg ${common}><rect x="3.5" y="4.5" width="17" height="15" rx="2"></rect><path d="M3.5 9.5h17M9 9.5v10"></path></svg>`;
  }
  if (fmt === 'pptx') {
    return `<svg ${common}><rect x="3.5" y="4.5" width="17" height="11" rx="2"></rect><path d="M12 15.5V19M8.5 19h7"></path></svg>`;
  }
  return `<svg ${common}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path><path d="M14 3v5h5"></path></svg>`;
}

function renderArtifactList() {
  const box = panelBox();
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'art-list';

  if (!ARTIFACTS.items.length) {
    const note = document.createElement('div');
    note.className = 'preview-note';
    note.textContent = ARTIFACTS.loaded ? t('artifacts.empty') : t('artifacts.loading');
    wrap.appendChild(note);
    box.appendChild(wrap);
    return;
  }

  ARTIFACTS.items.forEach((item) => {
    const formats = artifactFormats(item);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'art-row';

    const icon = document.createElement('div');
    icon.className = 'art-icon';
    icon.innerHTML = artifactIconSvg(formats[0]);
    row.appendChild(icon);

    const main = document.createElement('div');
    main.className = 'art-main';
    const title = document.createElement('div');
    title.className = 'art-title';
    title.textContent = item.title || item.id;
    const meta = document.createElement('div');
    meta.className = 'art-meta';
    meta.textContent = [formats.join(' · '), artifactDate(item)].filter(Boolean).join('  ');
    main.appendChild(title);
    main.appendChild(meta);
    row.appendChild(main);

    const go = document.createElement('span');
    go.className = 'art-go';
    go.textContent = '›';
    row.appendChild(go);

    row.addEventListener('click', () => openArtifact(item));
    wrap.appendChild(row);
  });

  box.appendChild(wrap);
}

const PANEL = {
  tab: 'artifacts',
  // 产物 Tab 与弹层复用同一套渲染：target 决定写进哪里。
  // null = 弹层（#artifacts-body），否则写进传入的容器（#docs-body）。
  target: null,
};

function panelBox() {
  return PANEL.target || el.artifactsBody;
}

/** 打开浏览面板的某一段：产物 / 桌面文件 / 邮件，共用同一个弹层。 */
function openPanel(tab) {
  PANEL.target = null;          // 弹层永远写自己的容器
  el.artifacts.classList.remove('hidden');
  PANEL.tab = tab;
  if (el.tabArtifacts) el.tabArtifacts.classList.toggle('active', tab === 'artifacts');
  if (el.tabFiles) el.tabFiles.classList.toggle('active', tab === 'files');
  if (el.tabMail) el.tabMail.classList.toggle('active', tab === 'mail');
  if (el.artifactsTitle) {
    el.artifactsTitle.textContent =
      t(tab === 'files' ? 'files.title' : tab === 'mail' ? 'mail.title' : 'panel.browse');
  }
  if (tab === 'artifacts') {
    renderArtifactList();
    fetchArtifacts().then((items) => {
      if (items) items.forEach((it) => ARTIFACTS.seen.add(it.id));
      if (PANEL.tab === 'artifacts') renderArtifactList();
    });
  } else if (tab === 'files') {
    loadFiles(FILES.dir);
  } else if (tab === 'mail') {
    loadMail();
  }
}

function openArtifactsPanel() {
  openPanel('artifacts');
}

function closeArtifacts() {
  el.artifacts.classList.add('hidden');
  el.artifactsBody.innerHTML = '';
}

/* ============================================================
 * 桌面文件浏览（outputs/ 只读）
 *
 * 手机端可以主动「看桌面上有什么」，不再只能从聊天气泡点进去。
 * 纯只读：不提供删除 / 重命名 / 新建——浏览桌面文件不承担误删风险。
 * 目录点进去，文件点开走 openPreview（md/html/pdf/xlsx/pptx 全量支持）。
 * ============================================================ */

const FILES = { dir: '', parent: '', entries: [], truncated: false, loaded: false, loading: false };

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

function fileIconSvg(entry) {
  const common = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
  if (entry.kind === 'dir') {
    return `<svg ${common}><path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"></path></svg>`;
  }
  return artifactIconSvg(entry.ext || 'file');
}

async function loadFiles(dir) {
  FILES.loading = true;
  FILES.loaded = false;
  renderFilesList();
  try {
    const res = await apiFetch(
      `${API.filesList}?dir=${encodeURIComponent(dir || '')}&limit=200`);
    if (res.status === 401) { handleAuthFailure(); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const d = (data && data.data) || {};
    FILES.dir = d.dir || '';
    FILES.parent = d.parent || '';
    FILES.entries = d.entries || [];
    FILES.truncated = !!d.truncated;
    FILES.loaded = true;
  } catch (_) {
    FILES.entries = [];
  }
  FILES.loading = false;
  if (PANEL.tab === 'files') renderFilesList();
}

function fileRow(iconSvg, title, meta, onClick) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'art-row';
  const icon = document.createElement('div');
  icon.className = 'art-icon';
  icon.innerHTML = iconSvg;
  row.appendChild(icon);
  const main = document.createElement('div');
  main.className = 'art-main';
  const t1 = document.createElement('div');
  t1.className = 'art-title';
  t1.textContent = title;
  const t2 = document.createElement('div');
  t2.className = 'art-meta';
  t2.textContent = meta;
  main.appendChild(t1);
  main.appendChild(t2);
  row.appendChild(main);
  const go = document.createElement('span');
  go.className = 'art-go';
  go.textContent = '›';
  row.appendChild(go);
  row.addEventListener('click', onClick);
  return row;
}

function renderFilesList() {
  const box = panelBox();
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'art-list';

  // 面包屑：非根目录给一条「返回上一级」
  if (FILES.dir) {
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'art-row up-row';
    up.innerHTML = `<div class="art-icon">${artifactIconSvg('dir')}</div>`
      + '<div class="art-main"><div class="art-title"></div></div>';
    up.querySelector('.art-title').textContent = t('files.parent');
    up.addEventListener('click', () => loadFiles(FILES.parent));
    wrap.appendChild(up);
  }

  if (!FILES.entries.length) {
    const note = document.createElement('div');
    note.className = 'preview-note';
    note.textContent = FILES.loading ? t('preview.loading')
      : FILES.loaded ? t('files.empty') : t('files.failed');
    wrap.appendChild(note);
    box.appendChild(wrap);
    return;
  }

  FILES.entries.forEach((entry) => {
    const meta = entry.kind === 'dir' ? '' : fmtSize(entry.size);
    wrap.appendChild(fileRow(fileIconSvg(entry), entry.name, meta, () => {
      if (entry.kind === 'dir') loadFiles(entry.rel_path);
      else openPreview(entry.rel_path, entry.name);
    }));
  });

  if (FILES.truncated) {
    const note = document.createElement('div');
    note.className = 'preview-note';
    note.textContent = t('files.truncated');
    wrap.appendChild(note);
  }
  box.appendChild(wrap);
}

/* ============================================================
 * 手机只读邮件
 *
 * 凭据永远留在桌面端：这里只有 inbox / read / attachment 三个只读动作，
 * send / 删除 / 标记已读一律不存在。正文是邮件 HTML，用 iframe sandbox
 * 渲染且**不带 allow-scripts / allow-same-origin**——邮件里的脚本一律不跑。
 * 插件停用 → 503；未配邮箱 → 422 needs_config，显示引导而不是红色故障。
 * ============================================================ */

const MAIL = { items: [], loaded: false, loading: false, error: '', needsConfig: false };

async function loadMail() {
  MAIL.loading = true;
  MAIL.error = '';
  MAIL.needsConfig = false;
  renderMailList();
  try {
    const res = await apiFetch(`${API.mailInbox}?page=1&per_page=20`);
    if (res.status === 401) { handleAuthFailure(); return; }
    const data = await res.json().catch(() => null);
    if (res.status === 422 && data && data.needs_config) {
      MAIL.needsConfig = true;
      MAIL.items = [];
      MAIL.loaded = true;
    } else if (!res.ok) {
      MAIL.error = (data && data.error) || `HTTP ${res.status}`;
      MAIL.items = [];
    } else {
      MAIL.items = (data && data.data && data.data.items) || [];
      MAIL.loaded = true;
    }
  } catch (_) {
    MAIL.error = t('error.network');
  }
  MAIL.loading = false;
  if (PANEL.tab === 'mail') renderMailList();
}

function renderMailList() {
  const box = panelBox();
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'art-list';

  if (!MAIL.items.length) {
    const note = document.createElement('div');
    note.className = 'preview-note';
    note.textContent = MAIL.loading ? t('preview.loading')
      : MAIL.needsConfig ? t('mail.needsConfig')
      : MAIL.error ? t('mail.failed')
      : t('mail.empty');
    wrap.appendChild(note);
    box.appendChild(wrap);
    return;
  }

  MAIL.items.forEach((m) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'art-row mail-row';
    const icon = document.createElement('div');
    icon.className = 'art-icon mail-dot';
    if (!m.is_seen) icon.classList.add('unread');
    row.appendChild(icon);
    const main = document.createElement('div');
    main.className = 'art-main';
    const t1 = document.createElement('div');
    t1.className = 'art-title';
    if (!m.is_seen) t1.classList.add('unread');
    t1.textContent = m.subject || '';
    const t2 = document.createElement('div');
    t2.className = 'art-meta';
    t2.textContent = [m.from, String(m.date || '').slice(0, 25)]
      .filter(Boolean).join(' · ') + (m.has_attachments ? '  📎' : '');
    main.appendChild(t1);
    main.appendChild(t2);
    row.appendChild(main);
    const go = document.createElement('span');
    go.className = 'art-go';
    go.textContent = '›';
    row.appendChild(go);
    row.addEventListener('click', () => openMail(m.uid));
    wrap.appendChild(row);
  });

  box.appendChild(wrap);
}

async function openMail(uid) {
  el.previewTitle.textContent = '';
  el.previewDownload.classList.add('hidden');
  el.preview.classList.remove('hidden');
  previewNote(t('preview.loading'));
  try {
    const res = await apiFetch(API.mailRead(uid));
    if (res.status === 401) { handleAuthFailure(); return; }
    const data = await res.json().catch(() => null);
    if (res.status === 422 && data && data.needs_config) {
      previewNote(t('mail.needsConfig'));
      return;
    }
    if (!res.ok || !data || !data.data) throw new Error(`HTTP ${res.status}`);
    const m = data.data;
    el.previewTitle.textContent = m.subject || '';
    const doc = document.createElement('div');
    doc.className = 'doc mail-doc';
    const meta = document.createElement('div');
    meta.className = 'mail-meta';
    meta.textContent = [m.from, String(m.date || '').slice(0, 25)]
      .filter(Boolean).join(' · ');
    doc.appendChild(meta);
    if (m.body_html) {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-popups');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.className = 'mail-frame';
      frame.srcdoc = m.body_html;
      doc.appendChild(frame);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'mail-text';
      pre.textContent = m.body || '';
      doc.appendChild(pre);
    }
    (m.attachments || []).forEach((att) => {
      const name = att.filename || att.name || '';
      if (!name) return;
      const a = document.createElement('a');
      a.className = 'mail-att';
      a.textContent = name;
      // 附件下载复用 withToken（query 兜底）；body 请求仍走 Authorization 头
      a.href = withToken(API.mailAttachment(uid, name));
      a.setAttribute('download', name);
      doc.appendChild(a);
    });
    el.previewBody.innerHTML = '';
    el.previewBody.appendChild(doc);
  } catch (_) {
    previewNote(t('mail.failed'));
  }
}

/* ============================================================
 * 上传文件的 xlsx 网格渲染 → 已抽至 ui/sheet.js（renderSheetGrid(grid, t)）
 * ============================================================ */

/** 打开一份产物：md 直接渲染，xlsx/pptx 走后端转 PDF（200/202/503 三态） */
async function openArtifact(item) {
  const formats = artifactFormats(item);
  const fmt = formats.includes('md') ? 'md' : formats[0];
  if (!fmt) return;

  el.previewTitle.textContent = item.title || item.id;
  el.previewDownload.classList.remove('hidden');
  el.previewDownload.setAttribute('href', withToken(API.artifactDownload(item.id, fmt)));
  el.previewDownload.setAttribute('download', '');
  el.preview.classList.remove('hidden');
  previewNote(t('preview.loading'));

  if (fmt === 'md') {
    try {
      const res = await apiFetch(API.artifactText(item.id));
      if (res.status === 401) { handleAuthFailure(); return; }
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const content = (data && data.data && data.data.content) || '';
      const doc = document.createElement('div');
      doc.className = 'doc';
      doc.innerHTML = renderMarkdown(content);
      el.previewBody.innerHTML = '';
      el.previewBody.appendChild(doc);
    } catch (_) {
      previewNote(t('preview.failed'));
    }
    return;
  }

  // xlsx / pptx：先用 HEAD 探状态，避免把 202/503 的 JSON 直接塞进 iframe
  const url = withToken(API.artifactPreview(item.id, fmt));
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let status = 0;
    try {
      const res = await apiFetch(url, { method: 'HEAD' });
      status = res.status;
    } catch (_) {
      status = 0;
    }
    if (status === 200) {
      const frame = document.createElement('iframe');
      frame.src = url;
      el.previewBody.innerHTML = '';
      el.previewBody.appendChild(frame);
      return;
    }
    if (status === 202) {
      previewNote(t('artifacts.converting'));
      await new Promise((r) => setTimeout(r, 2500));
      continue;
    }
    previewNote(t('preview.unsupported'));
    return;
  }
  previewNote(t('artifacts.converting'));
}

/** 一轮回答结束后，看看这轮是不是新产出了文件；有就在气泡下面挂一排入口 */
async function announceNewArtifacts(bubble) {
  if (!bubble || !bubble.isConnected) return;
  const items = await fetchArtifacts();
  if (!items) return;
  const fresh = items.filter((it) => !ARTIFACTS.seen.has(it.id));
  items.forEach((it) => ARTIFACTS.seen.add(it.id));
  if (!fresh.length) return;

  const box = document.createElement('div');
  box.className = 'art-inline';
  const head = document.createElement('div');
  head.className = 'art-inline-head';
  head.textContent = fresh.length === 1
    ? t('artifacts.newOne')
    : t('artifacts.newMany', { n: fresh.length });
  box.appendChild(head);

  fresh.forEach((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-pill';
    btn.innerHTML = `${iconSvg('file')}<span class="fname"></span>`;
    btn.querySelector('.fname').textContent = item.title || item.id;
    btn.addEventListener('click', () => openArtifact(item));
    box.appendChild(btn);
  });

  bubble.appendChild(box);
}

/* ============================================================
 * 登录态 / 设备绑定
 *
 * 三条路径，优先级从高到低：
 *  1. 已绑定 → Ed25519 握手；失败分两类：
 *       认证类（401 / instance 不符 / 本机没有私钥）→ 清绑定，进配对页
 *       网络类 → 不阻塞，进界面（后续请求自然会报）
 *  2. 未绑定但管理员 cookie 仍有效 → 旧路径，兼容一个版本（方案 P0 风险条款）
 *  3. 都没有 → 配对页
 * ============================================================ */

function showGate() {
  el.boot.classList.add('hidden');
  el.app.classList.add('hidden');
  if (el.pair) el.pair.classList.add('hidden');
  el.gate.classList.remove('hidden');
}

function showPair(reason) {
  el.boot.classList.add('hidden');
  el.app.classList.add('hidden');
  el.gate.classList.add('hidden');
  if (!el.pair) return;
  el.pair.classList.remove('hidden');
  if (el.pairNote) {
    const note = reason ? t(`pair.reason.${reason}`) : '';
    el.pairNote.textContent = note;
    el.pairNote.classList.toggle('hidden', !note);
  }
  // 2026-11-25：配对码手输路径已清出前端（用户裁决），扫码是唯一入口。
  // 旧版深链 /m/#pair=123456 一并移除——提交按钮已不存在，留着只会让
  // 旧链接死在一个没有任何可操作元素的页面上。
  // 配对码为主路径（2026-11-25 二次裁决）：直接聚焦码输入框
  if (el.pairCode) setTimeout(() => el.pairCode.focus(), 60);
}

function enterApp() {
  el.boot.classList.add('hidden');
  el.gate.classList.add('hidden');
  if (el.pair) el.pair.classList.add('hidden');
  el.app.classList.remove('hidden');
  updateConnUI(runtime.conn.snapshot());
  setView(runtime.view || 'home');
  syncSendState();
  // 显示后再量高度：隐藏状态下 scrollHeight 为 0，会让输入框初始高度算错
  autoGrow();
  if (runtime.history.length) scrollToBottom(false);
  if (runtime.binding) refreshHome(false);
}

/** 401：绑定失效（被吊销 / 桌面端重装）。清掉绑定进配对页，绝不停在空白页。 */
function handleAuthFailure() {
  if (runtime.binding) {
    clearBinding();
    runtime.binding = null;
    showPair('expired');
    return;
  }
  showGate();
}

/* ---------------- 配对页 ---------------- */

function defaultDeviceName() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  return 'mobile';
}

function showPairError(msg) {
  if (!el.pairNote) return;
  el.pairNote.textContent = msg;
  el.pairNote.classList.remove('hidden');
}

// 内购入口：/m/brand 带 purchase_url 才亮出来（未付费被闸时的唯一出路）
function setupPurchaseEntry() {
  const url = String(runtime.brand && runtime.brand.purchase_url || '').trim();
  const btn = el.purchaseBtn;
  if (!btn) return;
  if (!url) { btn.classList.add('hidden'); return; }
  btn.href = url;
  btn.classList.remove('hidden');
}

function pairErrorText(code) {
  // 内部代号只留控制台：用户界面里出现 [signature verification failed]
  // 或 [timeout] 这种东西，等于让人对着一串看不懂的字反复重试。
  console.debug('[pair] failed:', code);
  if (code === 'instance_mismatch') return t('pair.mismatch');
  if (code === 'instance_offline') return t('pair.relayOffline');
  // 网络层：这两个是「点了没反应」的真身，必须说人话，不能落进「码过期」的兜底
  if (code === 'timeout') return t('pair.timeout');
  if (code === 'network') return t('pair.network');
  if (code === 'storage_failed') return t('pair.storage');
  if (code === 'mobile_requires_paid') {
    setupPurchaseEntry();
    return t('pair.requiresPaid');
  }
  if (code === 'no_ed25519' || code === 'no-keypair') return t('pair.unsupported');
  // 2026-11-25 教训：claim 成功后 handshake 失败（签名/nonce 等）也落到这句文案，
  // 用户被误导成「码过期」反复重试 —— 实际绑定已建立，重开 App 即进界面。
  // 但把服务端原文拼上去同样不可取（英文异常/代号），所以只给含可执行动作的兜底。
  return t('pair.failed');
}

async function setupPairing() {
  const key = await ensureKeypair();
  if (!key.supported) {
    if (el.pairSubmit) el.pairSubmit.disabled = true;
    if (el.pairHint) el.pairHint.textContent = t('pair.unsupported');
    return;
  }
  if (el.pairName && !el.pairName.value) el.pairName.value = defaultDeviceName();
}

/**
 * 配对按钮的忙碌态。
 *
 * 2026-11-25 反复被投诉「点连接桌面端没反应」，查下来两个原因叠加：
 *   1) 请求无超时（已在 binding.js postJSON 修掉），内核卡住时永远不返回；
 *   2) 即使在做，按钮也只是变灰、文案还是「连接桌面端」，用户判断不出是在跑。
 * 所以这里必须让按钮自己在说话：连接中… → 失败恢复原文案 + 明确错误。
 */
function setPairBusy(busy) {
  if (!el.pairSubmit) return;
  el.pairSubmit.disabled = !!busy;
  if (busy) {
    if (!el.pairSubmit.dataset.idleText) {
      el.pairSubmit.dataset.idleText = el.pairSubmit.textContent || '';
    }
    el.pairSubmit.textContent = t('pair.connecting');
  } else if (el.pairSubmit.dataset.idleText) {
    el.pairSubmit.textContent = t('pair.action');
  }
}

// 同一时刻只允许一个配对流程在跑：配对码一次性，双击会因为第二次必然 400
// 而把「第一次其实成功了」的结果覆盖成失败。
let pairInFlight = false;

async function submitPair(event) {
  if (event) event.preventDefault();
  if (pairInFlight) return;
  const code = (el.pairCode && el.pairCode.value || '').trim();
  if (!/^\d{6}$/.test(code)) { showPairError(t('pair.badCode')); return; }
  // 配对是一次性动作：此刻的基址来自用户手填的地址，而不是「上次用过的」——
  // 否则第一次配对（还没有任何绑定）永远只能打同源。
  const typed = el.pairAddr ? el.pairAddr.value : '';
  const base = normalizeBase(typed);
  if (typed.trim() && !base) { showPairError(t('pair.badAddr')); return; }
  // 扫码填入的中转基址带路径（/relay/i/<iid>），而 normalizeBase 只留 origin，
  // 会把中转路由信息抹掉。中转只按 instance_id 路由，丢了这段就会打到中转机
  // 自己的站点，配对码根本不在那台机器的库里。所以请求用原始基址，
  // 并把 relay 一并交给 pairWithCode 记进绑定，之后外网启动才走得到家里。
  const rawBase = String(typed || '').trim().replace(/\/+$/, '');
  const viaRelay = /\/relay\/i\/[^/]+$/i.test(rawBase);
  const at = (p) => `${viaRelay ? rawBase : base}${p}`;
  pairInFlight = true;
  setPairBusy(true);

  try {
    const out = await pairWithCode({
      code,
      deviceName: ((el.pairName && el.pairName.value) || '').trim() || defaultDeviceName(),
      url: at(API.pairClaim),
      base: viaRelay ? '' : base,
      relay: viaRelay ? rawBase : '',
    });
    if (!out.ok) {
      // 2026-11-29 修复：码无效时清空输入框。桌面端换码/码过期后，手机里留着的
      // 旧码永远 400；用户会一直点「连接桌面端」重试，连点 10 次还会触发 IP 限流，
      // 表现为「怎么都连不上」。清空后必须重新扫码，才能拿到桌面当前有效的码。
      if (/pair code invalid or expired/i.test(String(out.error || ''))) {
        if (el.pairCode) el.pairCode.value = '';
        showPairError(t('pair.codeExpired'));
        return;
      }
      showPairError(pairErrorText(out.error));
      return;
    }
    const hs = await handshake(out.binding, {
      challenge: at(API.authChallenge),
      verify: at(API.authVerify),
    });
    if (!hs.ok) {
      // 配对已经成功、只是握手没过：绑定在库里是有效的，必须说清楚，
      // 否则用户会以为白配了又去重新生成码，反复消耗。
      showPairError(pairErrorText(hs.error));
      return;
    }
    runtime.binding = hs.binding;
    // 2026-11-25：这里不再 location.reload()。
    // reload 会立刻重跑 boot() → 再握手一次；只要这一步有任何闪失
    // （密钥读不出 / 网络抖动 / 内核正在重启），boot() 就 clearBinding()
    // 把用户踢回配对页。用户看到的就是「明明连上了，一重开又没了」。
    // 配对与握手都已经成功、绑定也已落盘，直接把界面切过去。
    // 2026-11-28：配对走中继时 binding.base 为空（直连基址未知）。立即
    // 进入主界面时 apiFetch 会以空基址落到**同源** —— 外网同源是中转机
    // 自己的站点，不是家里的桌面端（首页数据 404 →「桌面端版本较旧」
    // 假警报）。刚配对成功走的就是中继，直接把运行时基址切过去；
    // 下次启动由 detectRoute 按裁决语义正常收敛。
    if (!runtime.binding.base && runtime.binding.relay) {
      runtime.binding.base = runtime.binding.relay;
    }
    await loadAgentName();
    runtime.history = loadHistory();
    renderThread();
    enterApp();
    return;
  } catch (err) {
    showPairError(pairErrorText((err && err.message) || 'failed'));
  } finally {
    pairInFlight = false;
    setPairBusy(false);
  }
}

/* ============================================================
 * 扫码配对
 *
 * 二维码内容由桌面端 `/m/pair/code` 生成（pair_payload）：
 *   {v:1, code:"123456", iid:"<uuid>", bases:["http://192.168.1.5:8084/", ...], relay:"https://.../"}
 *
 * 为什么不是「扫码打开网页」：PWA 必须从 https 源加载（Service Worker 要求安全上下文），
 * 而桌面端在局域网里只有 http。所以扫码的正确语义是**在已打开的页面里读出参数**，
 * 而不是让浏览器跳到一个连不上的地址。
 *
 * 兼容旧格式：`...#pair=123456` 的旧二维码扫出来仍按「当前源」配对
 * （手输表单已移除，此兼容只服务旧版桌面端生成的码）。
 * ============================================================ */

const SCAN = { detector: null, stream: null, timer: 0, running: false, busy: false,
               canvas: null, ctx: null };

/* jsQR 兜底：旧版 Android WebView 与 iOS Safari 没有 BarcodeDetector。
 * vendored 纯 JS（src/vendor/jsQR.js，UMD 全局 window.jsQR），只在首次
 * 需要时动态加载一次，原生检测器可用的浏览器完全不受影响。 */
let jsQRPromise = null;
function loadJsQR() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  if (!jsQRPromise) {
    jsQRPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/m/vendor/jsQR.js';
      s.onload = () => (window.jsQR ? resolve(window.jsQR)
                                     : reject(new Error('jsqr-no-global')));
      s.onerror = () => { jsQRPromise = null; reject(new Error('jsqr-load-failed')); };
      document.head.appendChild(s);
    });
  }
  return jsQRPromise;
}

/** jsQR 路径的取帧画布（尺寸跟视频流走）。 */
function scanCanvas(video) {
  if (!SCAN.canvas) {
    SCAN.canvas = document.createElement('canvas');
    SCAN.ctx = SCAN.canvas.getContext('2d', { willReadFrequently: true });
  }
  const w = video.videoWidth || 640;
  const h = video.videoHeight || 480;
  if (SCAN.canvas.width !== w || SCAN.canvas.height !== h) {
    SCAN.canvas.width = w;
    SCAN.canvas.height = h;
  }
  return SCAN.canvas;
}

function closeScan() {
  SCAN.running = false;
  if (SCAN.timer) { clearTimeout(SCAN.timer); SCAN.timer = 0; }
  if (SCAN.stream) {
    SCAN.stream.getTracks().forEach((track) => track.stop());
    SCAN.stream = null;
  }
  if (el.scanVideo) el.scanVideo.srcObject = null;
  if (el.scan) el.scan.classList.add('hidden');
}

/** 把二维码里的中转站点拼成带 instance_id 的中转基址；缺字段返回空串。 */
function relayScopedBase(payload) {
  const origin = String((payload && payload.relay) || '').replace(/\/+$/, '');
  const iid = String((payload && payload.iid) || '').trim();
  if (!/^https?:\/\//i.test(origin) || !iid) return '';
  return `${origin}/relay/i/${iid}`;
}

/** 从扫码文本里取码与地址。
 *  返回 'ok'（码+地址都拿到）、'nobase'（码拿到了但页面协议不允许用这个地址）
 *  或 'nopair'（根本不是配对码）。 */
function applyPairPayload(text) {
  let payload = null;
  try { payload = JSON.parse(text); } catch (_) { payload = null; }
  if (!payload || !payload.code) {
    const legacy = /#pair=(\d{6})/.exec(String(text || ''));
    if (legacy) { el.pairCode.value = legacy[1]; return 'ok'; }
    return 'nopair';
  }
  el.pairCode.value = String(payload.code).slice(0, 6);
  const bases = (Array.isArray(payload.bases) ? payload.bases : []).filter(Boolean);
  // https 页面不能请求 http 地址（混合内容会被浏览器直接拦掉），
  // 所以 https 场景只认 https 基址；http 场景优先最近的局域网地址。
  // 例外：APK 壳（UA 含 VeroRunShell）已在壳层 setMixedContentMode(ALWAYS_ALLOW)，
  // https 页面请求局域网 http 接口不会被拦 —— 此时 http 基址照样可用，
  // 家里无中转时扫码直连才走得通。普通浏览器（看不到该 UA）行为不变。
  // 中转项必须带 /relay/i/<iid>；裸站点是中转机自己，配不上家里的桌面端。
  const relayBase = relayScopedBase(payload);
  const relayOrigin = String(payload.relay || '').replace(/\/+$/, '');
  const inShell = /VeroRunShell\/[\d.]+/.test(navigator.userAgent || '');
  const httpsBase = bases.find(
    (u) => /^https:\/\//i.test(u) && u.replace(/\/+$/, '') !== relayOrigin) || '';
  const httpBase = bases.find((u) => /^http:\/\//i.test(u)) || '';
  // 工单 W-20261129-05 §2.3：APK 壳优先局域网直连（https 局域网 → http 局域网 → 中继），
  // 同一 Wi-Fi 下配对完成即刻走局域网，首字耗时不再绕公网。
  // 普通浏览器（无 VeroRunShell 标记）行为不变：https 页面受混合内容限制，
  // 仍只认同源 https 基址（中继 / https 局域网网关）。
  const chosen = inShell
    ? (httpsBase || httpBase || relayBase)
    : (location.protocol === 'https:'
      ? (relayBase || httpsBase)
      : (httpBase || relayBase || httpsBase));
  if (!chosen) return 'nobase';
  el.pairAddr.value = chosen;
  return 'ok';
}

async function openScan() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showPairError(t('pair.scanUnsupported'));
    return;
  }
  // 原生 BarcodeDetector 优先；没有（老 WebView / iOS）或格式不全时
  // 懒加载 jsQR 兜底，两条路径对用户行为完全一致。
  let native = false;
  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats().catch(() => []);
      if (!formats.length || formats.includes('qr_code')) {
        SCAN.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        native = true;
      }
    } catch (_) { /* 构造失败走兜底 */ }
  }
  if (!native) {
    SCAN.detector = null;
    try {
      await loadJsQR();
    } catch (_) {
      showPairError(t('pair.scanUnsupported'));
      return;
    }
  }
  try {
    SCAN.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    el.scanVideo.srcObject = SCAN.stream;
    await el.scanVideo.play().catch(() => {});
    el.scan.classList.remove('hidden');
    SCAN.running = true;
    scanTick();
  } catch (err) {
    closeScan();
    if (err && err.name === 'NotAllowedError') showPairError(t('pair.scanDenied'));
    else {
      console.error('[scan] open failed:', err);
      showPairError(t('pair.scanUnsupported'));
    }
  }
}

async function scanTick() {
  if (!SCAN.running || SCAN.busy) return;
  SCAN.busy = true;
  try {
    let text = '';
    if (SCAN.detector) {
      const found = await SCAN.detector.detect(el.scanVideo);
      text = found && found.length ? (found[0].rawValue || '') : '';
    } else {
      // jsQR 兜底：把视频帧画进离屏 canvas 再解
      const video = el.scanVideo;
      if (video.videoWidth) {
        const canvas = scanCanvas(video);
        SCAN.ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = SCAN.ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = window.jsQR(img.data, img.width, img.height,
                                 { inversionAttempts: 'dontInvert' });
        text = (code && code.data) || '';
      }
    }
    if (text) {
      const verdict = applyPairPayload(text);
      closeScan();
      if (verdict === 'ok') { submitPair(); return; }
      showPairError(t(verdict === 'nobase' ? 'pair.scanNeedRelay' : 'pair.scanNotPair'));
      return;
    }
  } catch (err) {
    // 单帧失败（对焦未完成等）不中断，继续下一帧
    console.debug('[scan] detect skipped:', err && err.message);
  } finally {
    SCAN.busy = false;
  }
  if (SCAN.running) SCAN.timer = setTimeout(scanTick, SCAN.detector ? 220 : 120);
}

/* ============================================================
 * 视图路由（5 Tab）
 *
 * 单页五视图：首页 / 自选 / 对话 / 产物 / 我的。
 * 切视图不销毁 DOM —— 对话列表、草稿、任务进度全部保留，
 * 这也是「数据 → 对话」闭环能做到一键带上下文的前提。
 * ============================================================ */

const VIEWS = ['home', 'watch', 'chat', 'analysis', 'docs', 'me'];

function setView(name, opts = {}) {
  const next = VIEWS.includes(name) ? name : 'home';
  runtime.view = next;
  document.querySelectorAll('.view').forEach((node) => {
    node.classList.toggle('active', node.dataset.view === next);
  });
  document.querySelectorAll('#tabbar button[data-view]').forEach((btn) => {
    // 分析页不占 Tab（保持 5 格），归属首页分组：进分析时首页仍高亮，
    // 否则底部一排全是灰的，看起来像导航坏了。
    const on = btn.dataset.view === (next === 'analysis' ? 'home' : next);
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (next === 'home') refreshHome(false);
  else if (next === 'watch') loadWatch();
  else if (next === 'analysis') loadJobs(opts.force === true);
  else if (next === 'docs') renderDocsTab(false);
  else if (next === 'me') { renderMe(); setMePage('main'); }
  else if (next === 'chat') {
    if (runtime.history.length && !opts.keepScroll) scrollToBottom(false);
    // 显示后再量高度：隐藏状态下 scrollHeight 为 0
    setTimeout(autoGrow, 0);
  }
}

/* ============================================================
 * 连接态 → 界面
 * ============================================================ */

const CONN_LABEL = {
  [CONN.CONNECTING]: 'conn.connecting',
  [CONN.DIRECT]: 'conn.direct',
  [CONN.RELAY]: 'conn.relay',
  [CONN.DEGRADED]: 'conn.degraded',
  [CONN.OFFLINE]: 'conn.offline',
};

function shortId(id) {
  const s = String(id || '');
  if (!s) return '';
  return s.length > 10 ? `…${s.slice(-8)}` : s;
}

/** 当前路由的 i18n key：局域网直连 / 直连 / 中继（工单 W-20261129-05）。 */
function routeKeyOf(snap) {
  if (snap.via === 'direct' && isLanBase(snap.base)) return 'conn.route.lan';
  return `conn.route.${snap.via}`;
}

function timeAgo(ts) {
  const diff = Math.max(0, Date.now() - Number(ts || 0));
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('conn.checked');
  return t('conn.minutesAgo', { n: min });
}

function updateConnUI(snap) {
  runtime.online = isOnlineState(snap.state);
  if (el.connStrip) el.connStrip.dataset.state = snap.state;
  if (el.connLabel) el.connLabel.textContent = t(CONN_LABEL[snap.state] || 'conn.connecting');
  if (el.connRoute) {
    if (snap.state === CONN.OFFLINE) {
      el.connRoute.textContent = t('conn.offlineHint');
    } else if (snap.via) {
      // 没有 RTT（例如同源兼容路径的 0ms）也要说清走的是哪条路，
      // 否则右侧只剩一个箭头，用户看不出「连的是桌面端还是中继」。
      // 工单 W-20261129-05：局域网地址要明说「局域网直连」，别只写「直连」。
      const route = t(routeKeyOf(snap));
      el.connRoute.textContent = snap.latency
        ? `${route} · ${t('conn.latency', { ms: snap.latency })}`
        : route;
    } else {
      el.connRoute.textContent = '';
    }
  }
  if (el.diagRoute) el.diagRoute.textContent = snap.via ? t(routeKeyOf(snap)) : t('conn.route.none');
  if (el.diagLatency) el.diagLatency.textContent = snap.latency ? t('conn.latency', { ms: snap.latency }) : '—';
  if (el.diagSync) el.diagSync.textContent = snap.lastSync ? timeAgo(snap.lastSync) : t('conn.never');
  if (el.diagInstance) el.diagInstance.textContent = shortId(snap.instanceId) || '—';
  // 同源部署时 base 是空串：直接显示「—」等于什么也没说，补上页面自己的源
  if (el.diagBase) el.diagBase.textContent = snap.base || location.origin;
  if (el.meConnVal) el.meConnVal.textContent = t(CONN_LABEL[snap.state] || 'conn.connecting');
  if (el.meConnSub) el.meConnSub.textContent = snap.base || t('me.connDesc');
  syncSendState();
}

function toggleConnPanel(force) {
  if (!el.connPanel) return;
  const open = force === undefined ? el.connPanel.classList.contains('hidden') : force;
  el.connPanel.classList.toggle('hidden', !open);
  if (el.connStrip) el.connStrip.setAttribute('aria-expanded', open ? 'true' : 'false');
}

/* ============================================================
 * 首页 / 自选
 * ============================================================ */

function fmtNum(n, digits = 2) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return Number(n).toFixed(digits);
}

function fmtPct(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function toneOf(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return 'flat';
  return Number(n) > 0 ? 'up' : Number(n) < 0 ? 'down' : 'flat';
}

function bandName(idx) {
  return t(`band.${Math.min(6, Math.max(0, idx))}`);
}

/** 七档条：只点亮当前档，其余留轨道色（不插值，避免看起来像连续量） */
function renderBands(node, idx) {
  if (!node) return;
  node.innerHTML = '';
  for (let i = 0; i < 7; i += 1) {
    const seg = document.createElement('i');
    seg.className = `b${i}${i === idx ? ' on' : ''}`;
    node.appendChild(seg);
  }
}

function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function emptyBox(title, hint) {
  const box = node('div', 'empty-box');
  if (title) box.appendChild(node('b', '', title));
  if (hint) box.appendChild(node('span', '', hint));
  return box;
}

async function refreshHome(force) {
  // 未配对但同源（管理员 cookie 旧路径）也要能取数：基址为空时 apiFetch 走同源
  if (!el.app || el.app.classList.contains('hidden')) return;
  if (runtime.ovStatus === 'loading') return;
  const snap = readSnapshot((runtime.binding && runtime.binding.instance_id) || '');
  if (snap && !runtime.ov) {
    // 先上快照，避免首屏空着等网络
    runtime.ov = snap.data;
    runtime.ovAt = snap.at;
    runtime.ovStale = true;
  }
  runtime.ovStatus = 'loading';
  renderHome();
  renderWatch();
  try {
    const out = await loadOverview((path, init) => apiFetch(path, init), {
      instanceId: (runtime.binding && runtime.binding.instance_id) || '',
      // 断连时绕开 TTL：宁可多探一次也拿快照并标上「离线快照 · N 分钟前」，
      // 不能让 45 秒内的旧缓存冒充刚取到的数据
      force: !!force || isOffline(),
    });
    runtime.ov = out.data || runtime.ov;
    runtime.ovAt = out.at || runtime.ovAt;
    runtime.ovError = out.error || '';
    runtime.ovStale = !!out.stale;
    if (out.ok) runtime.conn.markSynced();
  } catch (_) {
    runtime.ovError = 'network';
  } finally {
    runtime.ovStatus = 'done';
    renderHome();
    renderWatch();
  }
}

function renderResearch() {
  if (!el.homeResearch) return;
  const ov = runtime.ov;
  el.homeResearch.innerHTML = '';
    const head = node('div', 'card-head');
    head.appendChild(node('span', 'ct', t('home.research')));
    if (ov && ov.research && ov.research.derived) {
      head.appendChild(node('span', 'badge', t('stock.derived')));
    }
    // 分析页不占 Tab，这里是它的正规入口：研判卡右上角进入。
    const more = node('button', 'more', t('home.allAnalysis'));
    more.type = 'button';
    more.addEventListener('click', () => openAnalysis(''));
    head.appendChild(more);
    el.homeResearch.appendChild(head);

    if (runtime.ovError === 'bff_missing') {
      el.homeResearch.appendChild(node('h2', '', t('home.bffMissing')));
      el.homeResearch.appendChild(node('p', 'rsub', t('home.bffMissingHint')));
      const act = node('button', 'btn-sm', t('home.retry'));
      act.style.maxWidth = '140px';
      act.addEventListener('click', () => refreshHome(true));
      el.homeResearch.appendChild(act);
      return;
    }

    if (!ov || !ov.research) {
      if (runtime.ovStatus === 'loading') {
        el.homeResearch.appendChild(node('h2', 'skel skel-line', ' '));
        el.homeResearch.appendChild(node('p', 'rsub skel skel-line', ' '));
        return;
      }
      el.homeResearch.appendChild(node('h2', '', t('home.researchEmpty', { agent: agentLabel() })));
      const run = node('button', 'btn-sm primary', t('home.runResearch'));
      run.style.maxWidth = '170px';
      run.addEventListener('click', () => {
        askAthena(t('home.runResearch'));
      });
      el.homeResearch.appendChild(run);
      return;
    }

    const r = ov.research;
    el.homeResearch.appendChild(node('h2', '', r.title || t('home.researchEmpty', { agent: agentLabel() })));
    if (r.headline) el.homeResearch.appendChild(node('p', 'rsub', r.headline));

    if (r.score !== null && r.score !== undefined) {
      const meta = node('div', 'stock-band-row');
      meta.appendChild(node('span', '', `${t('stock.band')} · ${bandName(bandIndex(r.score))}`));
      meta.appendChild(node('span', '', r.confidence !== null ? t('stock.confidence', { n: Math.round(r.confidence) }) : ''));
      el.homeResearch.appendChild(meta);
      const bars = node('div', 'bands');
      renderBands(bars, bandIndex(r.score));
      el.homeResearch.appendChild(bars);
    }

    if (r.drivers && r.drivers.length) {
      const grid = node('div', 'drivers');
      r.drivers.forEach((d) => {
        const cell = node('div', 'driver');
        cell.appendChild(node('div', 'dl', d.label));
        const v = node('div', `dv ${d.tone === 'down' ? 'down' : d.tone === 'up' ? 'up' : ''}`,
          d.value === null ? '—' : String(d.value));
        cell.appendChild(v);
        grid.appendChild(cell);
      });
      el.homeResearch.appendChild(grid);
    }

  if (r.job && r.job.state) {
    const p = node('div', 'prog-wrap');
    // 状态是要给人看的中文/英文，不能把库里的 done / queued 原样贴出来
    p.appendChild(node('div', 'wmeta',
      `${r.job.title || ''} · ${jobStateLabel(r.job.state)}`));
    el.homeResearch.appendChild(p);
  }
}

/** 任务状态 → 文案；未登记的状态回落原文，总比空白好。 */
function jobStateLabel(state) {
  const key = `job.state.${String(state || '').toLowerCase()}`;
  const label = t(key);
  return label === key ? String(state || '') : label;
}

function renderHome() {
  if (!el.homeHello) return;
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'home.morning' : hour < 18 ? 'home.afternoon' : 'home.evening';
  el.homeHello.textContent = t(greet);

  const ov = runtime.ov;
  const asOf = ov && ov.asOf ? ov.asOf : (runtime.ovAt ? new Date(runtime.ovAt).toLocaleTimeString() : '');
  if (el.homeAsof) {
    if (runtime.ovStale && runtime.ovAt) {
      el.homeAsof.textContent = t('home.offlineSnapshot', { time: timeAgo(runtime.ovAt) });
    } else {
      el.homeAsof.textContent = asOf ? t('home.asof', { time: asOf }) : '';
    }
  }

  // 指数
  if (el.homeIndices) {
    el.homeIndices.innerHTML = '';
    const indices = (ov && ov.indices) || [];
    if (!indices.length) {
      for (let i = 0; i < 3; i += 1) {
        const box = node('div', 'idx-card');
        box.appendChild(node('div', 'iname skel skel-line'));
        box.appendChild(node('div', 'ival skel', ' '));
        el.homeIndices.appendChild(box);
      }
    } else {
      indices.forEach((row) => {
        const box = node('div', 'idx-card');
        box.appendChild(node('div', 'iname', row.name || row.code || ''));
        box.appendChild(node('div', 'ival', fmtNum(row.last, 2)));
        box.appendChild(node('div', `ichg ${toneOf(row.chg)}`, fmtPct(row.chg)));
        el.homeIndices.appendChild(box);
      });
    }
  }

  // 今日研判
  renderResearch();

  // 未读
  if (el.homeUnread) {
    const unread = (ov && ov.unread) || { mail: 0, artifacts: 0 };
    const has = unread.mail > 0 || unread.artifacts > 0;
    el.homeUnread.classList.toggle('hidden', !has);
    if (has && el.homeUnreadText) {
      // 英文的「1 个新产物」不能写成 "1 new artifacts"，单数单独一支文案
      const one = unread.artifacts === 1;
      el.homeUnreadText.textContent = unread.mail && unread.artifacts
        ? t(one ? 'home.unreadBoth1' : 'home.unreadBoth', { m: unread.mail, n: unread.artifacts })
        : unread.mail
          ? t('home.unreadMail', { n: unread.mail })
          : t(one ? 'home.unreadDocs1' : 'home.unreadDocs', { n: unread.artifacts });
    }
  }

  // 首页自选（前 3 条）
  if (el.homeWatch) {
    el.homeWatch.innerHTML = '';
    const rows = (ov && ov.watchlist) || [];
    if (!rows.length) {
      el.homeWatch.appendChild(emptyBox('', runtime.ovStatus === 'loading' ? t('home.loading') : t('home.emptyWatch')));
    } else {
      rows.slice(0, 3).forEach((row) => el.homeWatch.appendChild(watchRow(row)));
    }
  }
}

/* 筛选口径直接绑七档，不另算一套多空判定：
 * 0-2 档（≥ +10）看多，3 档（-10 ~ +10）中性，4-6 档（< -10）看空。 */
const WATCH_FILTERS = {
  up: (idx) => idx <= 2,
  mid: (idx) => idx === 3,
  down: (idx) => idx >= 4,
};

function watchMatchQuery(row, q) {
  if (!q) return true;
  const hay = `${row.name || ''} ${row.code || ''}`.toLowerCase();
  return hay.includes(q);
}

function renderWatch() {
  if (!el.watchList) return;
  el.watchList.innerHTML = '';
  const ov = runtime.ov;
  // 首屏 overview 只带前 3 条（弱网省流量）；自选页要全部，故单独拉一次。
  // 离线时退回 overview 的 3 条 + 快照标注，比空白好。
  const rows = runtime.watchRows || (ov && ov.watchlist) || [];
  const loading = runtime.watchStatus === 'loading' || runtime.ovStatus === 'loading';
  const q = runtime.watchQuery.trim().toLowerCase();

  if (el.watchAsOf) {
    el.watchAsOf.textContent = runtime.ovStale && runtime.ovAt
      ? t('home.offlineSnapshot', { time: timeAgo(runtime.ovAt) })
      : (ov && ov.asOf ? t('home.asof', { time: ov.asOf }) : '');
  }

  // 计数按「搜索后的集合」算，否则输入 688 时还显示「看多 4」会让人以为筛选坏了
  const scoped = rows.filter((row) => watchMatchQuery(row, q));
  const counts = { all: scoped.length, up: 0, mid: 0, down: 0 };
  scoped.forEach((row) => {
    if (row.score === null || row.score === undefined) return;
    const idx = bandIndex(row.score);
    if (idx <= 2) counts.up += 1;
    else if (idx === 3) counts.mid += 1;
    else counts.down += 1;
  });
  syncWatchFilters(counts);

  const pick = WATCH_FILTERS[runtime.watchFilter];
  const visible = pick
    ? scoped.filter((row) => row.score !== null && row.score !== undefined && pick(bandIndex(row.score)))
    : scoped;

  if (!visible.length) {
    const filtered = rows.length > 0;
    el.watchList.appendChild(emptyBox(
      loading ? '' : t(filtered ? 'watch.emptyFiltered' : 'watch.empty'),
      loading ? t('home.loading') : t(filtered ? 'watch.emptyFilteredHint' : 'watch.emptyHint'),
    ));
    return;
  }
  visible.forEach((row) => el.watchList.appendChild(watchRow(row)));
}

function syncWatchFilters(counts) {
  if (!el.watchFilters) return;
  const labels = {
    all: t('watch.filterAll'),
    up: t('watch.filterUp'),
    mid: t('watch.filterMid'),
    down: t('watch.filterDown'),
  };
  el.watchFilters.querySelectorAll('button[data-wf]').forEach((btn) => {
    const key = btn.dataset.wf;
    btn.textContent = `${labels[key] || key} ${counts[key] || 0}`;
    btn.classList.toggle('on', runtime.watchFilter === key);
  });
}

/** 拉自选全量。BFF 缺失（404）时标记 missing，页面回落到 overview 的 3 条。 */
async function loadWatch(force = false) {
  if (runtime.watchStatus === 'loading') return;
  if (!force && runtime.watchStatus === 'done' && runtime.watchRows) {
    renderWatch();
    return;
  }
  runtime.watchStatus = 'loading';
  renderWatch();
  try {
    const res = await apiFetch(`${API.watchlist}?limit=50`);
    if (res.status === 404 || res.status === 501) {
      runtime.watchStatus = 'missing';
      renderWatch();
      return;
    }
    if (res.status === 401) {
      runtime.watchStatus = 'error';
      handleAuthFailure();
      return;
    }
    // 403 是 scope 越权，不是绑定失效：报错但不清绑定（见文件头约定）
    if (res.status === 403) {
      runtime.watchStatus = 'error';
      renderWatch();
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    const payload = body && body.ok !== false && body.data ? body.data : body;
    runtime.watchRows = (Array.isArray(payload.items) ? payload.items : [])
      .map(normalizeRow).filter(Boolean);
    runtime.watchStatus = 'done';
  } catch (_) {
    runtime.watchStatus = 'error';
  }
  renderWatch();
}

function watchRow(row) {
  const btn = node('button', 'wrow');
  btn.type = 'button';

  const left = node('div', '');
  left.style.minWidth = '0';
  left.appendChild(node('div', 'wname', row.name || row.code || ''));
  left.appendChild(node('div', 'wcode', row.code || ''));
  if (row.derived) left.appendChild(node('div', 'wmeta', t('watch.derived')));
  btn.appendChild(left);

  const right = node('div', 'wcol');
  // 只显示涨跌幅、不显示价格是说不通的：用户看自选第一眼要的是「多少钱」。
  if (row.last !== null && row.last !== undefined) {
    right.appendChild(node('div', 'wlast', fmtNum(row.last)));
  }
  right.appendChild(node('div', `wchg ${toneOf(row.chg)}`, fmtPct(row.chg)));
  if (row.score !== null && row.score !== undefined) {
    const wrap = node('div', 'wbands');
    const bars = node('div', 'bands');
    renderBands(bars, bandIndex(row.score));
    wrap.appendChild(bars);
    // 列表里只留「条 + 数字」：档位名进详情页，英文变长也不会把行撑破
    if (row.confidence !== null && row.confidence !== undefined) {
      wrap.appendChild(node('span', 'wconf', `${Math.round(row.confidence)}%`));
    }
    right.appendChild(wrap);
  }
  btn.appendChild(right);

  btn.addEventListener('click', () => openStock(row));
  return btn;
}

/* ---------------- 分析（研判任务） ----------------
 *
 * 这一页只做三件事：选标的、选模式、把后端任务列表画出来。
 * 模式 → 队列的映射（analyze/discuss/research 对应哪个 scope）在后端
 * `mobile_service.submit_analysis_job`，壳层不复制一份，避免两边口径漂移。
 */

const JOB_STATE_LABEL = {
  queued: 'job.state.queued',
  running: 'job.state.running',
  done: 'job.state.done',
  failed: 'job.state.failed',
};

const MODE_LABEL = {
  analyze: 'analysis.mode.analyze',
  discuss: 'analysis.mode.discuss',
  research: 'analysis.mode.research',
};

/** 任务只带 symbol；名称从自选或 overview 里借用，借不到就只显示代码。 */
function symbolName(symbol) {
  const code = String(symbol || '').toUpperCase();
  if (!code) return '';
  const pools = [runtime.watchRows, (runtime.ov && runtime.ov.watchlist) || []];
  for (const pool of pools) {
    for (const row of pool || []) {
      if (String(row.code || '').toUpperCase() === code) return row.name || '';
    }
  }
  return '';
}

function jobTime(raw) {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw).slice(5, 16);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function normalizeJob(raw) {
  if (!raw || !raw.id) return null;
  const progress = raw.progress === null || raw.progress === undefined
    ? null : Number(raw.progress);
  return {
    id: String(raw.id),
    mode: String(raw.mode || raw.type || 'analyze').toLowerCase(),
    symbol: String(raw.symbol || ''),
    state: String(raw.state || '').toLowerCase(),
    progress: Number.isFinite(progress) ? progress : null,
    createdAt: raw.created_at || '',
    finishedAt: raw.finished_at || '',
    error: String(raw.error || ''),
    errorCode: String(raw.error_code || ''),
  };
}

function jobRow(job) {
  const row = node('div', 'jrow');
  const main = node('div', 'jmain');

  const name = symbolName(job.symbol);
  const title = [name || job.symbol || '—', t(MODE_LABEL[job.mode] || 'analysis.mode.analyze')]
    .filter(Boolean).join(' · ');
  main.appendChild(node('div', 'jtitle', title));

  const meta = [t(JOB_STATE_LABEL[job.state] || 'job.state.unknown')];
  const when = job.finishedAt || job.createdAt;
  if (when) meta.push(jobTime(when));
  if (job.state === 'running' && job.progress !== null) {
    meta.push(`${Math.round(job.progress)}%`);
  }
  main.appendChild(node('div', 'jmeta', meta.join(' · ')));

  // 失败原因原样展示：LLM 缺 key 与「无数据源」是两类问题，只写「失败」等于
  // 让用户去桌面端猜。后端已截断到 400 字，这里不再二次加工。
  if (job.state === 'failed' && job.error) {
    main.appendChild(node('div', 'jerr', job.error));
  }

  row.appendChild(main);
  const badge = node('span', `jstate st-${job.state || 'unknown'}`,
    t(JOB_STATE_LABEL[job.state] || 'job.state.unknown'));
  row.appendChild(badge);
  return row;
}

function renderJobs() {
  if (!el.analysisHistory) return;
  const rows = runtime.jobs || [];
  const active = rows.filter((r) => r.state === 'queued' || r.state === 'running');
  const history = rows.filter((r) => r.state !== 'queued' && r.state !== 'running');
  const loading = runtime.jobsStatus === 'loading';

  el.analysisActive.innerHTML = '';
  el.analysisHistory.innerHTML = '';

  if (runtime.jobsStatus === 'missing') {
    el.analysisHistory.appendChild(emptyBox(
      t('analysis.missing'), t('analysis.missingHint')));
    return;
  }
  if (runtime.jobsStatus === 'error') {
    el.analysisHistory.appendChild(emptyBox(
      t('analysis.loadError'), t('analysis.loadErrorHint')));
    return;
  }

  if (!active.length) {
    el.analysisActive.appendChild(emptyBox(
      loading ? '' : t('analysis.noRunning'),
      loading ? t('home.loading') : t('analysis.noRunningHint')));
  } else {
    active.forEach((job) => el.analysisActive.appendChild(jobRow(job)));
  }

  if (!history.length) {
    el.analysisHistory.appendChild(emptyBox(
      loading ? '' : t('analysis.noHistory'),
      loading ? t('home.loading') : t('analysis.noHistoryHint')));
  } else {
    history.forEach((job) => el.analysisHistory.appendChild(jobRow(job)));
  }
}

async function loadJobs(force = false) {
  if (runtime.jobsStatus === 'loading') return;
  if (!force && runtime.jobsStatus === 'done' && runtime.jobs) {
    renderJobs();
    return;
  }
  runtime.jobsStatus = 'loading';
  renderJobs();
  try {
    const res = await apiFetch(`${API.jobs}?limit=20`);
    if (res.status === 404 || res.status === 501) {
      // BFF 未部署：说清「这台桌面端版本较旧」，不要伪装成「没有任务」。
      runtime.jobsStatus = 'missing';
      renderJobs();
      return;
    }
    if (res.status === 401) {
      runtime.jobsStatus = 'error';
      handleAuthFailure();
      return;
    }
    // 403 是 scope 越权，不是绑定失效：报错但不清绑定（见文件头约定）
    if (res.status === 403) {
      runtime.jobsStatus = 'error';
      renderJobs();
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    const payload = body && body.ok !== false && body.data ? body.data : body;
    runtime.jobs = (Array.isArray(payload.items) ? payload.items : [])
      .map(normalizeJob).filter(Boolean);
    runtime.jobsStatus = 'done';
  } catch (_) {
    runtime.jobsStatus = 'error';
  }
  renderJobs();
}

/** 提交研判。参数只发 symbol + mode，其余（scope 归属、复用判定）都在后端。 */
async function submitAnalysis(mode, symbolArg) {
  if (runtime.submitting) return;
  const symbol = (symbolArg || (el.analysisSymbol && el.analysisSymbol.value) || '').trim();
  if (!symbol) {
    notify(t('analysis.needSymbol'));
    if (el.analysisSymbol) el.analysisSymbol.focus();
    return;
  }
  if (isOffline()) {
    notify(t('analysis.offline'));
    return;
  }

  runtime.submitting = mode;
  if (el.analysisModes) el.analysisModes.dataset.busy = '1';
  try {
    const res = await apiFetch(API.jobs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol, mode }),
    });
    if (res.status === 404 || res.status === 501) {
      notify(t('analysis.unsupported'));
      return;
    }
    if (res.status === 401) {
      handleAuthFailure();
      return;
    }
    // 403 是 scope 越权，不是绑定失效：只提示，不跳配对、不清绑定
    if (res.status === 403) {
      notify(t('error.scope'));
      return;
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok === false) {
      // 后端的 error 是给人看的（如 invalid symbol），原样透出比「提交失败」有用
      notify((body && body.error) || t('analysis.submitFailed'));
      return;
    }
    const data = (body && body.data) || {};
    notify(data.reuse ? t('analysis.reused') : t('analysis.queued'));
    loadJobs(true);
  } catch (_) {
    notify(t('analysis.submitFailed'));
  } finally {
    runtime.submitting = '';
    if (el.analysisModes) delete el.analysisModes.dataset.busy;
  }
}

/** 打开分析页。symbol 由调用方给（例如从个股详情带过来），留空则沿用上次输入。 */
function openAnalysis(symbol) {
  if (symbol && el.analysisSymbol) el.analysisSymbol.value = String(symbol);
  setView('analysis');
}

/* ---------------- 个股详情 ---------------- */

function openStock(row) {
  runtime.stock = row;
  if (!el.stockSheet) return;
  renderStockHead(row);
  syncStockWatchBtn();

  // 图表与详情重置：上一只的图/任务不能带过来
  runtime.chart = { period: 'daily', status: 'idle', periods: null };
  if (el.stockJobs) { el.stockJobs.innerHTML = ''; el.stockJobs.classList.add('hidden'); }
  if (el.stockDeep) { el.stockDeep.innerHTML = ''; el.stockDeep.classList.add('hidden'); }
  if (el.stockChartWrap) el.stockChartWrap.classList.add('hidden');
  if (el.chartTabs) el.chartTabs.classList.add('hidden');
  renderChartTabs();

  el.stockSheet.classList.add('open');
  // 薄弹层先行渲染 overview 行数据，brief 再补信号/任务/行情刷新（单请求）
  loadStockBrief(row.code);
  loadStockDetail(row.code);
  // 打开即画日K（canvas 在 class 切换后读 clientWidth，浏览器会强制回流，尺寸是对的）
  void loadChart();
}

function renderStockHead(row) {
  el.stockName.textContent = row.name || row.code || '';
  el.stockCode.textContent = row.code || '';
  el.stockPrice.textContent = fmtNum(row.last, 2);
  el.stockChg.textContent = fmtPct(row.chg);
  el.stockChg.className = toneOf(row.chg);

  const idx = row.score !== null && row.score !== undefined ? bandIndex(row.score) : null;
  el.stockBandName.textContent = idx === null ? '—' : bandName(idx);
  el.stockConf.textContent = row.confidence !== null && row.confidence !== undefined
    ? t('stock.confidence', { n: Math.round(row.confidence) }) : '';
  renderBands(el.stockBands, idx === null ? -1 : idx);

  el.stockMetrics.innerHTML = '';
  const metrics = row.metrics || {};
  Object.keys(metrics).slice(0, 4).forEach((key) => {
    const cell = node('div', 'met');
    cell.appendChild(node('span', '', key));
    const v = metrics[key];
    cell.appendChild(node('b', '', v === null || v === undefined ? '—' : String(v)));
    el.stockMetrics.appendChild(cell);
  });
  if (!el.stockMetrics.children.length) el.stockMetrics.classList.add('hidden');
  else el.stockMetrics.classList.remove('hidden');

  el.stockDrivers.classList.toggle('hidden', !(row.drivers && row.drivers.length));
  el.stockDrivers.innerHTML = '';
  if (row.drivers && row.drivers.length) {
    el.stockDrivers.appendChild(node('div', 'card-head')).appendChild(node('span', 'ct', t('stock.drivers')));
    const grid = node('div', 'drivers');
    row.drivers.forEach((d) => {
      const label = typeof d === 'string' ? d : (d.label || d.name || '');
      const cell = node('div', 'driver');
      cell.appendChild(node('div', 'dl', label));
      grid.appendChild(cell);
    });
    el.stockDrivers.appendChild(grid);
  }
}

/* ---------------- 个股详情：brief / 任务 / 自选 ---------------- */

/**
 * 详情聚合（/m/api/stock/<s>/brief）：行情刷新 + 最新信号 + 该标的最近任务。
 * BFF 未部署（404/501）→ 安静退出，弹层保留 overview 行数据，不报红。
 */
async function loadStockBrief(symbol) {
  if (!symbol || isOffline()) return;
  try {
    const res = await apiFetch(API.stockBrief(symbol));
    if (res.status === 401) { handleAuthFailure(); return; }
    if (!res.ok) return; // 404/501/502/503：保持弹层现有内容
    const body = await res.json().catch(() => null);
    const d = body && body.ok !== false ? body.data : null;
    if (!d || !runtime.stock || runtime.stock.code !== symbol) return;
    runtime.stock = Object.assign({}, runtime.stock, d);
    renderStockHead({ code: symbol, name: d.name, last: d.last, chg: d.chg,
      score: d.directionScore, confidence: d.confidence, drivers: runtime.stock.drivers });
    renderStockJobs(d.jobs || []);
  } catch (_) { /* 网络失败不打断弹层 */ }
}

/** 该标的的最近研判任务（brief.jobs），运行中的带进度，点击跳分析页 */
function renderStockJobs(jobs) {
  if (!el.stockJobs) return;
  el.stockJobs.innerHTML = '';
  if (!jobs.length) { el.stockJobs.classList.add('hidden'); return; }
  el.stockJobs.classList.remove('hidden');
  el.stockJobs.appendChild(node('div', 'card-head')).appendChild(node('span', 'ct', t('stock.jobs')));
  jobs.slice(0, 10).forEach((j) => {
    const row = node('button', 'job-row');
    row.type = 'button';
    const pct = j.progress !== null && j.progress !== undefined ? ` · ${Math.round(j.progress)}%` : '';
    const typeLabel = ['analyze', 'discuss', 'research'].includes(j.type)
      ? t(`analysis.mode.${j.type}`) : jobStateLabel(j.type);
    row.appendChild(node('span', 'jr-type', `${typeLabel}${pct}`));
    row.appendChild(node('span', 'jr-state', jobStateLabel(j.state)));
    if (j.state === 'running' || j.state === 'queued') row.classList.add('jr-live');
    row.addEventListener('click', () => {
      const code = runtime.stock && runtime.stock.code;
      closeStock();
      openAnalysis(code);
    });
    el.stockJobs.appendChild(row);
  });
}

/**
 * 详情第二屏（/m/api/stock/<s>/detail）：资金流 5 日 + 一致预期/预期差。
 * 两段独立降级：接口 404/501/503 或缺某段（meta.degraded）时只隐藏该卡片。
 */
async function loadStockDetail(symbol) {
  if (!symbol || isOffline() || !el.stockDeep) return;
  try {
    const res = await apiFetch(API.stockDetail(symbol));
    if (res.status === 401) { handleAuthFailure(); return; }
    if (!res.ok) return; // 老桌面端无此端点：安静跳过
    const body = await res.json().catch(() => null);
    const d = body && body.ok !== false ? body.data : null;
    if (!d || !runtime.stock || runtime.stock.code !== symbol) return;
    renderStockDeep(d);
  } catch (_) { /* 网络失败不打断详情 */ }
}

/** 资金流 + 预期差；两者都空则整卡隐藏（不显示空壳） */
function renderStockDeep(d) {
  if (!el.stockDeep) return;
  const flows = Array.isArray(d.moneyflow) ? d.moneyflow : [];
  const gap = d.gap && Array.isArray(d.gap.items) ? d.gap : null;
  el.stockDeep.innerHTML = '';
  if (!flows.length && !gap) { el.stockDeep.classList.add('hidden'); return; }
  el.stockDeep.classList.remove('hidden');

  if (flows.length) {
    el.stockDeep.appendChild(node('div', 'card-head')).appendChild(node('span', 'ct', t('stock.moneyflow')));
    flows.forEach((f) => {
      const row = node('div', 'deep-row');
      row.appendChild(node('span', 'dr-k', (f.day || '').slice(5) || '—'));
      const v = f.net;
      const val = node('span', 'dr-v');
      val.textContent = v === null || v === undefined
        ? '—' : `${fmtNum(v, 0)} ${t('stock.wan')}`;
      if (v !== null && v !== undefined) val.classList.add(toneOf(v));
      row.appendChild(val);
      el.stockDeep.appendChild(row);
    });
  }

  if (gap) {
    el.stockDeep.appendChild(node('div', 'card-head')).appendChild(node('span', 'ct', t('stock.expectation')));
    if (gap.verdict || gap.narrative) {
      const line = node('div', 'wmeta');
      line.style.margin = '2px 0 6px';
      line.textContent = [gap.verdict, gap.narrative].filter(Boolean).join(' · ');
      el.stockDeep.appendChild(line);
    }
    gap.items.forEach((it) => {
      const row = node('div', 'deep-row');
      row.appendChild(node('span', 'dr-k', it.label || ''));
      const parts = [];
      if (it.actual !== null && it.actual !== undefined) parts.push(`${t('stock.actual')} ${fmtNum(it.actual, 2)}${it.unit || ''}`);
      if (it.estimate !== null && it.estimate !== undefined) parts.push(`${t('stock.estimate')} ${fmtNum(it.estimate, 2)}${it.unit || ''}`);
      const tail = node('span', 'dr-v');
      if (it.surprise_pct !== null && it.surprise_pct !== undefined) {
        tail.textContent = fmtPct(it.surprise_pct);
        tail.classList.add(it.beat ? 'up' : 'down');
      }
      row.appendChild(node('span', 'dr-k2', parts.join('  ')));
      row.appendChild(tail);
      el.stockDeep.appendChild(row);
    });
  }
}

/** 加/移自选按钮：按当前自选表同步文案；BFF 未部署时点了给提示 */
function syncStockWatchBtn() {
  if (!el.stockWatch || !runtime.stock) return;
  const code = runtime.stock.code;
  const inList = (runtime.watchRows || []).some((r) => r.code === code);
  el.stockWatch.textContent = inList ? t('watch.remove') : t('watch.add');
  el.stockWatch.dataset.mode = inList ? 'remove' : 'add';
}

/** 自选写操作：POST/DELETE /m/api/watchlist；成功后同步本地表与按钮 */
async function toggleStockWatch() {
  const s = runtime.stock;
  if (!s || !el.stockWatch) return;
  if (isOffline()) { notify(t('analysis.offline')); return; }
  const remove = el.stockWatch.dataset.mode === 'remove';
  try {
    const url = remove ? `${API.watchAdd}?symbol=${encodeURIComponent(s.code)}` : API.watchAdd;
    const res = await apiFetch(url, remove
      ? { method: 'DELETE' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: s.code, alias: s.name || '' }) });
    if (!remove && res.status === 409) {
      notify(t('watch.already'));
      return;
    }
    if (!res.ok) {
      if (res.status === 401) { handleAuthFailure(); return; }
      notify(t('watch.changeFailed'));
      return;
    }
    notify(remove ? t('watch.removed') : t('watch.added'));
    if (remove) {
      runtime.watchRows = (runtime.watchRows || []).filter((r) => r.code !== s.code);
    } else if (runtime.watchRows) {
      runtime.watchRows.unshift({ code: s.code, name: s.name || s.code, last: s.last ?? null, chg: s.chg ?? null, score: s.score ?? null, confidence: null });
    }
    syncStockWatchBtn();
    renderWatch();
  } catch (_) {
    notify(t('watch.changeFailed'));
  }
}

/* ---------------- K线 / 分时（canvas 自绘，零第三方） ---------------- */

const CHART_PERIODS = ['intraday', 'daily', 'weekly'];
const KLINE_PARAM = { daily: 'daily', weekly: 'weekly' };

function renderChartTabs() {
  if (!el.chartTabs || !runtime.stock) return;
  el.chartTabs.classList.remove('hidden');
  const avail = runtime.chart.periods;
  el.chartTabs.querySelectorAll('button[data-ct]').forEach((btn) => {
    const p = btn.dataset.ct;
    // available_periods 由 BFF 下发；未知（老版本）时全部可点，等请求结果再置灰
    btn.disabled = Array.isArray(avail) && p !== 'intraday' && !avail.includes(KLINE_PARAM[p]);
    btn.classList.toggle('on', runtime.chart.period === p);
  });
}

function setChartPeriod(period) {
  if (!CHART_PERIODS.includes(period) || runtime.chart.period === period) return;
  runtime.chart.period = period;
  renderChartTabs();
  loadChart();
}

/** 图表入口：intraday → 分时；daily/weekly → K 线。失败语义就地写在 note 上。 */
async function loadChart() {
  const s = runtime.stock;
  if (!s || isOffline() || !el.stockChartWrap) return;
  const period = runtime.chart.period;
  const code = s.code;
  runtime.chart.status = 'loading';
  el.stockChartWrap.classList.remove('hidden');
  if (el.chartNote) el.chartNote.textContent = t('home.loading');
  try {
    const url = period === 'intraday'
      ? API.intraday(code)
      : API.kline(code, KLINE_PARAM[period], 90);
    const res = await apiFetch(url);
    if (!runtime.stock || runtime.stock.code !== code) return; // 已切到别的标的
    if (res.status === 401) { handleAuthFailure(); return; }
    if (!res.ok) {
      drawChartEmpty(res.status === 501 || res.status === 503 ? t('chart.unavailable') : t('chart.failed'));
      return;
    }
    const body = await res.json().catch(() => null);
    const d = body && body.ok !== false ? body.data : null;
    if (!d) { drawChartEmpty(t('chart.failed')); return; }
    // 可用周期由 BFF meta 下发（负缓存命中的周期不在其中），据此置灰档位
    const avail = body && body.meta && body.meta.available_periods;
    if (Array.isArray(avail)) { runtime.chart.periods = avail; renderChartTabs(); }
    if (el.chartNote) el.chartNote.textContent = '';
    if (period === 'intraday') drawIntraday(d.points || [], d.prev_close);
    else drawCandles(d.bars || []);
    runtime.chart.status = 'done';
  } catch (_) {
    drawChartEmpty(t('chart.failed'));
  }
}

/** 空态/失败：一条说明 + 空白画布，不画假坐标轴 */
function drawChartEmpty(message) {
  runtime.chart.status = 'error';
  if (el.chartNote) el.chartNote.textContent = message || '';
  const cv = el.stockChart;
  if (!cv) return;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
}

/**
 * 主题令牌 → canvas 颜色。组件内不写死十六进制（方案 §4.5），
 * 只读 app.css 里真实存在的令牌：--up/--down/--border/--muted/--text-2。
 */
function chartColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
  return {
    up: v('--up', '#ff6b6b'),
    down: v('--down', '#2fbf8f'),
    line: v('--border', 'rgba(255,255,255,.14)'),
    muted: v('--muted', '#78838f'),
    pin: v('--text-2', '#a8b3bf'),
  };
}

function setupCanvas() {
  const cv = el.stockChart;
  if (!cv) return null;
  const wrap = el.stockChartWrap;
  const w = Math.max(240, Math.floor((wrap ? wrap.clientWidth : 320) - 16));
  const h = 150;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  cv.width = w * dpr; cv.height = h * dpr;
  cv.style.width = `${w}px`; cv.style.height = `${h}px`;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/** 分时：价格折线 + 均价虚线 + 昨收基准线 */
function drawIntraday(points, prevClose) {
  const env = setupCanvas();
  if (!env) return;
  const { ctx, w, h } = env;
  const c = chartColors();
  const prices = points.map((p) => p.price).filter((v) => v !== null && v !== undefined);
  if (!prices.length) { drawChartEmpty(t('chart.empty')); return; }
  const base = prevClose !== null && prevClose !== undefined ? prevClose : prices[0];
  const all = prices.concat(base !== null && base !== undefined ? [base] : [], points.map((p) => p.avg).filter(Boolean));
  let lo = Math.min(...all); let hi = Math.max(...all);
  if (hi === lo) { hi += 0.01; lo -= 0.01; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const L = 4, R = 44, T = 8, B = 18;
  const x = (i) => L + (i / Math.max(points.length - 1, 1)) * (w - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
  // 网格 + 价格刻度
  ctx.strokeStyle = c.line; ctx.fillStyle = c.muted; ctx.font = '10px ui-monospace,monospace';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 2; g += 1) {
    const gy = T + (g / 2) * (h - T - B);
    ctx.beginPath(); ctx.moveTo(L, gy); ctx.lineTo(w - R, gy); ctx.stroke();
    ctx.fillText(fmtNum(hi - (g / 2) * (hi - lo), 2), w - R + 2, gy + 3);
  }
  // 昨收基准线
  if (base !== null && base !== undefined) {
    ctx.save(); ctx.setLineDash([3, 3]); ctx.strokeStyle = c.pin;
    ctx.beginPath(); ctx.moveTo(L, y(base)); ctx.lineTo(w - R, y(base)); ctx.stroke(); ctx.restore();
  }
  // 价格线（红涨绿跌按区间整体着色：相对昨收定色）
  const up = prices[prices.length - 1] >= base;
  ctx.strokeStyle = up ? c.up : c.down; ctx.lineWidth = 1.4;
  ctx.beginPath();
  let started = false;
  points.forEach((p, i) => {
    if (p.price === null || p.price === undefined) return;
    if (!started) { ctx.moveTo(x(i), y(p.price)); started = true; }
    else ctx.lineTo(x(i), y(p.price));
  });
  ctx.stroke();
  // 均价虚线
  if (points.some((p) => p.avg)) {
    ctx.save(); ctx.setLineDash([2, 3]); ctx.strokeStyle = c.muted; ctx.lineWidth = 1;
    ctx.beginPath();
    let st = false;
    points.forEach((p, i) => {
      if (!p.avg) return;
      if (!st) { ctx.moveTo(x(i), y(p.avg)); st = true; } else ctx.lineTo(x(i), y(p.avg));
    });
    ctx.stroke(); ctx.restore();
  }
}

/** 日K/周K：蜡烛图，红涨绿跌（中国口径） */
function drawCandles(bars) {
  const env = setupCanvas();
  if (!env) return;
  const { ctx, w, h } = env;
  const c = chartColors();
  if (!bars.length) { drawChartEmpty(t('chart.empty')); return; }
  let lo = Infinity; let hi = -Infinity;
  bars.forEach((b) => { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); });
  if (hi === lo) { hi += 0.01; lo -= 0.01; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const L = 4, R = 44, T = 8, B = 18;
  const step = (w - L - R) / bars.length;
  const bw = Math.max(1.5, Math.min(7, step * 0.6));
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
  ctx.strokeStyle = c.line; ctx.fillStyle = c.muted; ctx.font = '10px ui-monospace,monospace';
  for (let g = 0; g <= 2; g += 1) {
    const gy = T + (g / 2) * (h - T - B);
    ctx.beginPath(); ctx.moveTo(L, gy); ctx.lineTo(w - R, gy); ctx.stroke();
    ctx.fillText(fmtNum(hi - (g / 2) * (hi - lo), 2), w - R + 2, gy + 3);
  }
  // 末根价格标注
  const lastBar = bars[bars.length - 1];
  ctx.fillStyle = lastBar.c >= lastBar.o ? c.up : c.down;
  ctx.fillText(fmtNum(lastBar.c, 2), w - R + 2, y(lastBar.c) + 3);
  bars.forEach((b, i) => {
    const cx = L + (i + 0.5) * step;
    const up = b.c >= b.o;
    const col = up ? c.up : c.down;
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    // 影线
    ctx.beginPath(); ctx.moveTo(cx, y(b.h)); ctx.lineTo(cx, y(b.l)); ctx.stroke();
    // 实体：阴线空心、阳线实心（A 股习惯里阴线常用实绿，这里统一实心，宽度足够分辨）
    const yO = y(b.o); const yC = y(b.c);
    const top = Math.min(yO, yC); const bh = Math.max(Math.abs(yC - yO), 1);
    ctx.fillRect(cx - bw / 2, top, bw, bh);
  });
}

/* ---------------- 数据 → 对话 ---------------- */

function closeStock() {
  runtime.stock = null;
  if (el.stockSheet) el.stockSheet.classList.remove('open');
}

function askAthena(text) {
  closeStock();
  setView('chat');
  el.input.value = text;
  autoGrow();
  syncSendState();
  el.input.focus();
}

/* ============================================================
 * 产物 Tab
 * ============================================================ */

function setDocsTab(tab) {
  PANEL.tab = tab;
  document.querySelectorAll('#docs-tabs .docs-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.docs === tab);
  });
  renderDocsTab(true);
}

function renderDocsTab(force) {
  if (!el.docsBody) return;
  const tab = PANEL.tab || 'artifacts';
  PANEL.target = el.docsBody;
  if (tab === 'artifacts') {
    renderArtifactList();
    if (force || !ARTIFACTS.loaded) {
      fetchArtifacts().then((items) => {
        if (items) items.forEach((it) => ARTIFACTS.seen.add(it.id));
        if (PANEL.target === el.docsBody) renderArtifactList();
      });
    }
  } else if (tab === 'files') {
    if (force || !FILES.loaded) loadFiles(FILES.dir);
    else renderFilesList();
  } else if (tab === 'kb') {
    renderKbList();
    if (force || runtime.kb.rows === null) loadKbDocs();
  } else if (force || !MAIL.loaded) {
    loadMail();
  } else {
    renderMailList();
  }
}

/* ============================================================
 * 研报知识库（B5，工单 W-20261129-02）
 *
 * 只读：列表（/m/api/kb/docs）+ 语义检索（/m/api/kb/search）。
 * 503 = 知识库依赖未装载 → 「知识库不可用」，不是空态也不是报错。
 * ============================================================ */

async function loadKbDocs() {
  runtime.kb.status = 'loading';
  renderKbList();
  try {
    const res = await apiFetch(API.kbDocs(''));
    if (res.status === 401) { handleAuthFailure(); return; }
    if (res.status === 503) { runtime.kb.status = 'unavailable'; renderKbList(); return; }
    if (res.status === 404 || res.status === 501) { runtime.kb.status = 'missing'; renderKbList(); return; }
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    const payload = body && body.ok !== false && body.data ? body.data : {};
    runtime.kb.rows = Array.isArray(payload.items) ? payload.items : [];
    runtime.kb.status = 'done';
  } catch (_) {
    runtime.kb.status = 'error';
  }
  renderKbList();
}

function renderKbSearchBox() {
  // 检索框
  const searchWrap = node('div', 'wl-search');
  searchWrap.style.margin = '4px 0 10px';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20'); svg.setAttribute('width', '14'); svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.6');
  svg.innerHTML = '<circle cx="8.5" cy="8.5" r="5.5"></circle><path d="M13 13l4 4"></path>';
  searchWrap.appendChild(svg);
  const input = document.createElement('input');
  input.type = 'search';
  input.autocomplete = 'off';
  input.placeholder = t('kb.searchPh');
  input.value = runtime.kb.query || '';
  let kbTimer = 0;
  input.addEventListener('input', () => {
    runtime.kb.query = input.value || '';
    clearTimeout(kbTimer);
    kbTimer = setTimeout(() => runKbSearch(), 400);
  });
  searchWrap.appendChild(input);
  el.docsBody.appendChild(searchWrap);
}

function renderKbList() {
  if (!el.docsBody || (PANEL.tab || 'artifacts') !== 'kb') return;
  el.docsBody.innerHTML = '';
  const st = runtime.kb.status;

  renderKbSearchBox();

  if (st === 'unavailable' || st === 'missing') {
    el.docsBody.appendChild(emptyBox(
      st === 'missing' ? t('kb.missing') : t('kb.unavailable'),
      st === 'missing' ? t('analysis.missingHint') : t('kb.unavailableHint')));
    return;
  }
  if (runtime.kb.query && runtime.kb.query.trim().length >= 2) return; // 检索结果异步接管

  if (st === 'loading') {
    el.docsBody.appendChild(emptyBox('', t('home.loading')));
    return;
  }
  if (st === 'error') {
    el.docsBody.appendChild(emptyBox(t('kb.loadFailed'), t('analysis.loadErrorHint')));
    return;
  }
  const rows = runtime.kb.rows || [];
  if (!rows.length) {
    el.docsBody.appendChild(emptyBox(t('kb.empty'), t('kb.emptyHint')));
    return;
  }
  const card = node('div', 'card');
  card.style.padding = '4px 12px';
  rows.forEach((d) => {
    const btn = node('button', 'kb-row');
    btn.type = 'button';
    const left = node('div', '');
    left.style.minWidth = '0';
    left.appendChild(node('div', 'wname', d.name || d.id));
    const bits = [];
    if (d.symbol) bits.push(d.symbol);
    if (d.status) bits.push(d.status);
    if (d.chunks) bits.push(`${d.chunks} chunks`);
    left.appendChild(node('div', 'wcode', bits.join(' · ')));
    if (d.summary) left.appendChild(node('div', 'wmeta', d.summary));
    btn.appendChild(left);
    btn.addEventListener('click', () => runKbSearch(d.symbol || ''));
    card.appendChild(btn);
  });
  el.docsBody.appendChild(card);
}

/** 语义检索：结果以片段列表呈现；空 query 回落文档列表 */
async function runKbSearch() {
  const q = (runtime.kb.query || '').trim();
  if (q.length < 2) { renderKbList(); return; }
  if (isOffline()) return;
  el.docsBody.innerHTML = '';
  renderKbSearchBox();
  el.docsBody.appendChild(emptyBox('', t('home.loading')));
  try {
    const res = await apiFetch(API.kbSearch(q, ''));
    if (!res.ok) {
      el.docsBody.innerHTML = '';
      renderKbSearchBox();
      el.docsBody.appendChild(emptyBox(t('kb.unavailable'), t('kb.unavailableHint')));
      return;
    }
    const body = await res.json().catch(() => null);
    const payload = body && body.ok !== false && body.data ? body.data : {};
    const items = Array.isArray(payload.items) ? payload.items : [];
    el.docsBody.innerHTML = '';
    renderKbSearchBox();
    if (!items.length) { el.docsBody.appendChild(emptyBox(t('kb.noHits'), t('kb.noHitsHint'))); return; }
    const card = node('div', 'card');
    card.style.padding = '4px 12px';
    items.forEach((r) => {
      const row = node('div', 'kb-row');
      row.style.cursor = 'default';
      row.appendChild(node('div', 'wname', r.filename || r.doc_id || ''));
      const text = r.content || r.text || r.snippet || '';
      if (text) row.appendChild(node('div', 'wmeta', text));
      card.appendChild(row);
    });
    el.docsBody.appendChild(card);
  } catch (_) {
    el.docsBody.innerHTML = '';
    renderKbSearchBox();
    el.docsBody.appendChild(emptyBox(t('kb.loadFailed'), t('analysis.loadErrorHint')));
  }
}

/* ============================================================
 * 自选：远程标的检索 + 加自选（B4，工单 W-20261129-02）
 *
 * 输入 ≥2 字符 → /m/api/search（300ms 防抖）；主数据预热（warming）
 * 时如实提示。无结果/接口缺失时静默回落本地过滤，不抢原有交互。
 * ============================================================ */

function scheduleWatchSearch() {
  const ctl = runtime.searchCtl;
  clearTimeout(ctl.timer);
  ctl.timer = setTimeout(() => void runWatchSearch(), 300);
}

async function runWatchSearch() {
  const q = (el.watchQ && el.watchQ.value || '').trim();
  const box = el.watchResults;
  if (!box) return;
  if (q.length < 2 || q === runtime.searchCtl.last) {
    if (q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; }
    return;
  }
  runtime.searchCtl.last = q;
  const seq = (runtime.searchCtl.seq += 1);
  if (isOffline()) { box.classList.add('hidden'); return; }
  try {
    const res = await apiFetch(API.search(q));
    if (seq !== runtime.searchCtl.seq) return; // 过期响应丢弃
    if (!res.ok) { box.classList.add('hidden'); return; }
    const body = await res.json().catch(() => null);
    const d = body && body.ok !== false ? body.data : null;
    const items = (d && Array.isArray(d.items)) ? d.items : [];
    box.innerHTML = '';
    if (!items.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    if (d && d.warming) {
      const warm = node('div', 'wmeta');
      warm.style.padding = '6px 4px';
      warm.textContent = t('watch.warming');
      box.appendChild(warm);
    }
    items.forEach((it) => {
      const row = node('div', 'srow');
      const left = node('div', '');
      left.style.minWidth = '0';
      left.appendChild(node('div', 'wname', it.name || it.code));
      left.appendChild(node('div', 'wcode', it.code));
      row.appendChild(left);
      const add = node('button', 'btn-sm primary', t('watch.add'));
      add.type = 'button';
      add.addEventListener('click', () => void addWatchSymbol(it));
      row.appendChild(add);
      box.appendChild(row);
    });
  } catch (_) {
    box.classList.add('hidden');
  }
}

/** 检索结果 → 加自选。409 已存在按提示处理，成功后刷新全量。 */
async function addWatchSymbol(item) {
  if (!item || !item.code) return;
  if (isOffline()) { notify(t('analysis.offline')); return; }
  try {
    const res = await apiFetch(API.watchAdd, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: item.code, alias: item.name || '' }),
    });
    if (res.status === 409) { notify(t('watch.already')); return; }
    if (res.status === 401) { handleAuthFailure(); return; }
    if (!res.ok) { notify(t('watch.changeFailed')); return; }
    notify(t('watch.added'));
    if (el.watchResults) el.watchResults.classList.add('hidden');
    if (el.watchQ) el.watchQ.value = '';
    runtime.watchQuery = '';
    runtime.searchCtl.last = '';
    loadWatch(true);
  } catch (_) {
    notify(t('watch.changeFailed'));
  }
}

/* ============================================================
 * 我的（设置中心）
 * ============================================================ */

/* ---------------- 我的：存储 / 诊断 ----------------
 *
 * 只放「本机真能做」的两件事。账户资料、订阅、登录设备、推送开关一个都没放：
 * 那些能力在云端账户与推送通道（P0b），桌面端目前不提供接口，做成开关就是
 * 假开关——点了不生效比没有更糟。
 */

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function instanceId() {
  return (runtime.binding && runtime.binding.instance_id) || '';
}

function setMePage(page) {
  const show = (node, on) => node && node.classList.toggle('hidden', !on);
  show($('me-main'), page === 'main');
  show(el.mePageStorage, page === 'storage');
  show(el.mePageDiag, page === 'diag');
  show(el.mePageIndices, page === 'indices');
  if (page === 'storage') renderStorage();
  else if (page === 'diag') renderDiag();
  else if (page === 'indices') loadIndices();
  else refreshMeSummary();
}

/* ---------------- 首页市场（自定义显示哪些指数） ----------------
 * 数据只有一份：插件配置 index_selection。桌面端设置页改、手机这里改，
 * 走的是同一个字段，所以两端永远一致；候选表也来自插件，不在壳里另抄一份。
 */
const INDICES_MAX = 6;
let indicesState = { selection: [], candidates: [] };

async function loadIndices() {
  if (!el.indicesOptions) return;
  try {
    const res = await apiFetch('/m/api/index-selection');
    const body = await res.json();
    if (!body || !body.ok) throw new Error('load');
    const data = body.data || {};
    indicesState = {
      selection: (data.selection || []).map(String),
      candidates: Array.isArray(data.candidates) ? data.candidates : [],
    };
    renderIndices();
  } catch (_) {
    indicesState = { selection: [], candidates: [] };
    if (el.indicesOptions) el.indicesOptions.innerHTML = '';
    notify(t('indices.loadFailed'));
  }
}

function indexLabel(candidate) {
  const key = String(candidate.nameKey || '');
  const translated = key ? t(key) : '';
  return translated && translated !== key ? translated : String(candidate.name || candidate.symbol || '');
}

function renderIndices() {
  if (!el.indicesOptions) return;
  const { selection, candidates } = indicesState;
  el.indicesOptions.innerHTML = '';
  candidates.forEach((c) => {
    const sym = String(c.symbol || '');
    const on = selection.indexOf(sym) !== -1;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'me-row tappable';
    row.innerHTML = '<div class="mr-body"><div class="mr-title"></div></div><span class="mr-val"></span>';
    row.querySelector('.mr-title').textContent = indexLabel(c);
    row.querySelector('.mr-val').textContent = on ? '✓' : '';
    row.addEventListener('click', () => toggleIndex(sym));
    el.indicesOptions.appendChild(row);
  });
  if (el.meIndicesSub) el.meIndicesSub.textContent = t('indices.count', { n: selection.length });
}

function toggleIndex(symbol) {
  const list = indicesState.selection.slice();
  const at = list.indexOf(symbol);
  if (at !== -1) {
    if (list.length <= 1) { notify(t('indices.min')); return; }
    list.splice(at, 1);
  } else {
    if (list.length >= INDICES_MAX) { notify(t('indices.max')); return; }
    list.push(symbol);
  }
  indicesState.selection = list;
  renderIndices();
}

async function saveIndices() {
  try {
    const res = await apiFetch('/m/api/index-selection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selection: indicesState.selection }),
    });
    const body = await res.json().catch(() => null);
    if (!body || !body.ok) throw new Error('save');
    notify(t('indices.saved'));
    setMePage('main');
    refreshHome(true);
  } catch (_) {
    notify(t('indices.failed'));
  }
}

/** 设置首页只显示一个总量：本机可清理数据（历史 + 快照），口径与存储页一致 */
function refreshMeSummary() {
  if (!el.meStorageVal) return;
  const stats = localStats();
  el.meStorageVal.textContent = fmtBytes(stats.historyBytes + stats.snapshotBytes);
}

/** 总占用来自 navigator.storage.estimate()；拿不到就显示「暂无」，不编数字 */
function renderUsage() {
  if (!el.stUsageSub) return;
  storageUsage().then(({ usage, quota }) => {
    if (!el.stUsageSub) return;
    el.stUsageSub.textContent = usage
      ? (quota
        ? t('me.storageUsageSub', { size: fmtBytes(usage), quota: fmtBytes(quota) })
        : fmtBytes(usage))
      : t('me.storageEmpty');
  }).catch(() => { /* 估算失败不影响清理入口 */ });
}

function renderStorage() {
  const stats = localStats();
  if (el.stHistorySub) {
    el.stHistorySub.textContent = stats.historyCount
      ? t('me.storageHistorySub', { n: stats.historyCount, size: fmtBytes(stats.historyBytes) })
      : t('me.storageEmpty');
  }
  if (el.stHistoryClear) el.stHistoryClear.disabled = !stats.historyCount;

  const snap = snapshotStat(instanceId());
  if (el.stSnapSub) {
    el.stSnapSub.textContent = snap
      ? t('me.storageSnapshotSub', { time: timeAgo(snap.at), size: fmtBytes(snap.bytes) })
      : t('me.storageEmpty');
  }
  if (el.stSnapClear) el.stSnapClear.disabled = !snap;

  if (el.stCleanLight) el.stCleanLight.disabled = !stats.snapshotBytes;
  if (el.stCleanStandard) {
    el.stCleanStandard.disabled = !stats.snapshotBytes && !stats.historyBytes;
  }

  if (el.stPrefsSub) {
    const themeKey = { auto: 'me.themeAuto', light: 'me.themeLight', dark: 'me.themeDark' }[themeMode()];
    el.stPrefsSub.textContent = `${t(themeKey || 'me.themeAuto')} · ${runtime.locale === 'en-US' ? 'EN' : '中文'}`;
  }
  refreshMeSummary();
  renderUsage();
}

function clearHistory() {
  try {
    localStorage.removeItem(historyKey());
    // 未绑定时会读 legacy 键，清一半等于没清
    localStorage.removeItem(STORAGE.historyLegacy);
  } catch (_) { /* 隐私模式 */ }
  runtime.history = [];
  runtime.pending = [];
  renderThread();
  renderStorage();
  notify(t('me.cleared'));
}

/**
 * 三级清理：light 只清快照；standard 加快照+历史；deep 再清壳与语音缓存。
 * 任何一级都不解除配对、不删私钥（见 core/storage.js 头注释）。
 */
async function runCleanup(level) {
  if (level === 'deep' && !window.confirm(t('me.cleanConfirmDeep'))) return;
  const result = await clearLevel(level);
  if (level !== 'light') {
    runtime.history = [];
    runtime.pending = [];
    renderThread();
  }
  renderStorage();
  if (result.freed > 0) {
    notify(t('me.freed', { size: fmtBytes(result.freed) }));
  } else {
    // 部分内核拿不到配额差值：缓存确实清了，但报不出字节数
    notify(result.caches > 0 ? t('me.cleared') : t('me.cleanNothing'));
  }
}

function renderDiag() {
  const snap = runtime.conn.snapshot();
  if (el.dgVersion) el.dgVersion.textContent = APP_VERSION;
  if (el.dgInstance) el.dgInstance.textContent = shortId(instanceId()) || '—';
  if (el.dgConn) {
    const route = snap.via ? ` · ${t(`conn.route.${snap.via}`)}` : '';
    el.dgConn.textContent = `${t(CONN_LABEL[snap.state] || 'conn.connecting')}${route}`;
  }
  if (el.dgDatasource) {
    // 只说「聚合接口在不在」，不猜数据源健康：那要额外打一次 /m/api/connection
    el.dgDatasource.textContent = runtime.ovError === 'bff_missing'
      ? t('me.dsMissing')
      : (runtime.ov ? t('me.dsOk') : t('me.dsUnknown'));
  }
}

async function copyDiagnostics() {
  const snap = runtime.conn.snapshot();
  const payload = {
    app: `verorun-mobile ${APP_VERSION}`,
    locale: runtime.locale,
    theme: themeMode(),
    instance: instanceId(),
    device: (runtime.binding && runtime.binding.device_name) || '',
    conn: snap.state,
    via: snap.via || '',
    latency: snap.latency || 0,
    bff: (runtime.ov && runtime.ov.bff) || '',
    at: new Date().toISOString(),
  };
  const text = JSON.stringify(payload, null, 1);
  try {
    // 剪贴板 API 只在安全上下文可用；局域网 http 部署（很常见）会直接抛错，
    // 所以必须有 execCommand 兜底，否则「复制诊断」在最需要它的环境下失效。
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error('insecure context');
    }
    notify(t('me.copied'));
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      notify(ok ? t('me.copied') : t('me.copyFailed'));
    } catch (_) {
      notify(t('me.copyFailed'));
    }
  }
}

function renderMe() {
  const brand = runtime.brand || {};
  const name = brand.short_name || brand.name || '';
  if (el.meName) el.meName.textContent = name;
  if (el.meAvatar) el.meAvatar.textContent = (name || '·').slice(0, 1).toUpperCase();
  if (el.meSub) {
    const dev = (runtime.binding && runtime.binding.device_name) || '';
    const iid = shortId(runtime.binding && runtime.binding.instance_id);
    el.meSub.textContent = dev && iid
      ? `${t('me.device', { name: dev })} · ${t('me.bound', { id: iid })}`
      : (dev || '');
  }
  if (el.meVersion) el.meVersion.textContent = t('me.version', { v: APP_VERSION });
  if (el.meVoiceVal) el.meVoiceVal.textContent = ASR.ready ? t('me.voiceReady') : t('me.voiceMissing');
  syncThemeSeg();
  syncLangSeg();
  refreshMeSummary();
}

function syncThemeSeg() {
  if (!el.themeSeg) return;
  const mode = themeMode();
  el.themeSeg.querySelectorAll('button[data-theme-mode]').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.themeMode === mode);
  });
}

function syncLangSeg() {
  if (!el.langSeg) return;
  el.langSeg.querySelectorAll('button[data-lang]').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.lang === runtime.locale);
  });
}

/* ============================================================
 * 交互绑定
 * ============================================================ */

function autoGrow() {
  const node = el.input;
  node.style.height = 'auto';
  node.style.height = `${Math.min(node.scrollHeight, window.innerHeight * 0.34)}px`;
}

// 启动重试会二次进入 bindUI：重复绑监听会让一次点击触发多次请求，这里钉死只绑一遍。
let uiBound = false;

function bindUI() {
  if (uiBound) return;
  uiBound = true;
  if (el.statusRetry) el.statusRetry.addEventListener('click', () => { start(); });
  if (el.statusRepair) el.statusRepair.addEventListener('click', () => {
    clearBootTimer();
    clearBinding();
    runtime.binding = null;
    hideStatus();
    setupPairing().then(() => showPair('expired'));
  });

  // ---- 5 Tab ----
  if (el.tabbar) {
    el.tabbar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (btn) setView(btn.dataset.view);
    });
  }
  const btnMe = $('btn-me');
  if (btnMe) btnMe.addEventListener('click', () => setView('me'));

  // ---- 分析页 ----
  if (el.analysisModes) {
    el.analysisModes.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (btn) submitAnalysis(btn.dataset.mode);
    });
  }
  if (el.analysisBack) el.analysisBack.addEventListener('click', () => setView('home'));
  if (el.analysisRefresh) el.analysisRefresh.addEventListener('click', () => loadJobs(true));
  if (el.analysisSymbol) {
    el.analysisSymbol.addEventListener('keydown', (e) => {
      // 输入框回车 = 用默认模式（AI 研判）提交，少一次点按
      if (e.key === 'Enter') { e.preventDefault(); submitAnalysis('analyze'); }
    });
  }

  // ---- 连接态 ----
  if (el.connStrip) el.connStrip.addEventListener('click', () => toggleConnPanel());
  if (el.connClose) el.connClose.addEventListener('click', () => toggleConnPanel(false));
  if (el.connRetry) el.connRetry.addEventListener('click', () => retryConnection());
  document.addEventListener('click', (e) => {
    if (!el.connPanel || el.connPanel.classList.contains('hidden')) return;
    if (el.connPanel.contains(e.target) || el.connStrip.contains(e.target)) return;
    toggleConnPanel(false);
  });

  // ---- 主题 / 语言 ----
  if (el.themeSeg) {
    el.themeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-theme-mode]');
      if (!btn) return;
      applyTheme(btn.dataset.themeMode);
      syncThemeSeg();
      notify(t('me.themeChanged'));
    });
  }
  onThemeChange(() => {
    syncThemeSeg(); renderBandsAll();
    // 详情弹层开着且图已画过 → 重绘（canvas 颜色全部来自主题令牌）
    if (el.stockSheet && el.stockSheet.classList.contains('open') && runtime.chart.status === 'done') {
      loadChart();
    }
  });
  if (el.langSeg) {
    el.langSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-lang]');
      if (btn) setLocale(btn.dataset.lang);
    });
  }

  // ---- 自选：搜索与筛选（只在已加载数据上过滤，不再打接口） ----
  if (el.watchQ) {
    el.watchQ.addEventListener('input', () => {
      runtime.watchQuery = el.watchQ.value || '';
      renderWatch();
    });
  }
  if (el.watchFilters) {
    el.watchFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-wf]');
      if (!btn) return;
      runtime.watchFilter = btn.dataset.wf;
      renderWatch();
    });
  }

  // ---- 产物三段 ----
  const docsTabs = $('docs-tabs');
  if (docsTabs) {
    docsTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-docs]');
      if (btn) setDocsTab(btn.dataset.docs);
    });
  }

  // ---- 我的 ----
  const meConn = $('me-conn');
  if (meConn) meConn.addEventListener('click', () => { setView('home'); toggleConnPanel(true); });
  const meVoice = $('me-voice');
  if (meVoice) {
    meVoice.addEventListener('click', () => {
      if (!ASR.ready) { notify(t('voice.loading')); return; }
      setView('chat');
      toggleMic();
    });
  }
  const meReload = $('me-reload');
  if (meReload) meReload.addEventListener('click', () => location.reload());
  // 2026-11-29 修复：原来这里是 <a href="/admin/logout">，点「退出登录」会把手机
  // 带去网站后台的退出地址。移动端退出 = 清除本机设备绑定并回到配对页。
  const meLogout = $('me-logout');
  if (meLogout) {
    meLogout.addEventListener('click', () => {
      if (!window.confirm(t('menu.logoutConfirm'))) return;
      clearBinding();
      runtime.binding = null;
      clearHistory();
      showPair('manual');
    });
  }
  const meAbout = $('me-about');
  if (meAbout) meAbout.addEventListener('click', () => setMePage('diag'));

  // ---- 存储与缓存 ----
  const meStorage = $('me-storage');
  if (meStorage) meStorage.addEventListener('click', () => setMePage('storage'));
  const meIndices = $('me-indices');
  if (meIndices) meIndices.addEventListener('click', () => setMePage('indices'));
  const indicesBack = $('me-indices-back');
  if (indicesBack) indicesBack.addEventListener('click', () => setMePage('main'));
  const indicesSave = $('indices-save');
  if (indicesSave) indicesSave.addEventListener('click', () => { void saveIndices(); });
  const storageBack = $('me-storage-back');
  if (storageBack) storageBack.addEventListener('click', () => setMePage('main'));
  const diagBack = $('me-diag-back');
  if (diagBack) diagBack.addEventListener('click', () => setMePage('main'));
  if (el.stHistoryClear) {
    el.stHistoryClear.addEventListener('click', () => {
      if (!window.confirm(t('me.clearHistoryConfirm'))) return;
      clearHistory();
    });
  }
  if (el.stSnapClear) {
    el.stSnapClear.addEventListener('click', () => {
      clearSnapshot(instanceId());
      renderStorage();
      notify(t('me.cleared'));
    });
  }
  if (el.stCleanLight) {
    el.stCleanLight.addEventListener('click', () => { void runCleanup('light'); });
  }
  if (el.stCleanStandard) {
    el.stCleanStandard.addEventListener('click', () => { void runCleanup('standard'); });
  }
  if (el.stCleanDeep) {
    el.stCleanDeep.addEventListener('click', () => { void runCleanup('deep'); });
  }
  if (el.dgCopy) el.dgCopy.addEventListener('click', () => copyDiagnostics());
  const homeUnread = el.homeUnread;
  if (homeUnread) homeUnread.addEventListener('click', () => setDocsTab('mail'));
  const homeWatchMore = $('home-watch-more');
  if (homeWatchMore) homeWatchMore.addEventListener('click', () => setView('watch'));

  // ---- 个股详情 ----
  if (el.stockClose) el.stockClose.addEventListener('click', closeStock);
  if (el.stockAsk) {
    el.stockAsk.addEventListener('click', () => {
      const row = runtime.stock;
      if (!row) return;
      askAthena(t('stock.askPrompt', { name: row.name || row.code || '', code: row.code || '' }));
    });
  }
  // 发起研判（详情页三按钮）：mode 直接带标的，与分析页共用 submitAnalysis
  ['analyze', 'discuss', 'research'].forEach((mode) => {
    const btn = $(`stock-run-${mode}`);
    if (btn) {
      btn.addEventListener('click', () => {
        if (!runtime.stock) return;
        submitAnalysis(mode, runtime.stock.code);
      });
    }
  });
  if (el.stockWatch) el.stockWatch.addEventListener('click', () => void toggleStockWatch());
  if (el.chartTabs) {
    el.chartTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-ct]');
      if (btn && !btn.disabled) setChartPeriod(btn.dataset.ct);
    });
  }

  // ---- 自选远程检索（本地过滤继续生效，远程结果叠加显示）----
  if (el.watchQ) el.watchQ.addEventListener('input', () => scheduleWatchSearch());

  // ---- 对话 ----
  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });

  el.input.addEventListener('input', () => {
    autoGrow();
    syncSendState();
  });

  el.input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    if (coarse) return;           // 触屏：回车换行，用发送键提交
    if (e.shiftKey) return;       // Shift+Enter 换行
    e.preventDefault();
    submit();
  });

  el.btnStop.addEventListener('click', stop);
  el.errorClose.addEventListener('click', hideError);

  el.btnAttach.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', () => {
    // 必须先复制成数组：value='' 会把同一个 FileList 就地清空，
    // 先取引用再清空 → 拿到的是空列表（这个 bug 只有真跑一遍才看得见）
    const picked = Array.from(el.fileInput.files || []);
    el.fileInput.value = '';
    handlePickedFiles(picked);
  });
  el.previewClose.addEventListener('click', closePreview);
  el.artifactsClose.addEventListener('click', closeArtifacts);
  el.artifactsReload.addEventListener('click', () => openArtifactsPanel());
  el.btnMic.addEventListener('click', toggleMic);
  dic.done.addEventListener('click', finishDictation);
  dic.cancel.addEventListener('click', cancelDictation);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (el.stockSheet && el.stockSheet.classList.contains('open')) { closeStock(); return; }
    if (el.connPanel && !el.connPanel.classList.contains('hidden')) { toggleConnPanel(false); return; }
    if (!el.preview.classList.contains('hidden')) { closePreview(); return; }
    if (!el.artifacts.classList.contains('hidden')) { closeArtifacts(); return; }
  });

  $('btn-new').addEventListener('click', () => {
    if (!runtime.history.length) { setView('chat'); return; }
    if (!window.confirm(t('notice.newChatConfirm'))) return;
    runtime.history = [];
    saveHistory(true);
    renderThread();
    setView('chat');
    notify(t('notice.newChatDone'));
  });

  if (el.tabArtifacts) el.tabArtifacts.addEventListener('click', () => openPanel('artifacts'));
  if (el.tabFiles) el.tabFiles.addEventListener('click', () => openPanel('files'));
  if (el.tabMail) el.tabMail.addEventListener('click', () => openPanel('mail'));

  if (el.pairForm) el.pairForm.addEventListener('submit', submitPair);
  if (el.pairScan) el.pairScan.addEventListener('click', openScan);
  if (el.scanClose) el.scanClose.addEventListener('click', closeScan);
  if (el.pairCode) {
    el.pairCode.addEventListener('input', () => {
      el.pairCode.value = el.pairCode.value.replace(/\D/g, '').slice(0, 6);
    });
  }

  // 2026-11-29 修复：这里原来把「去登录」指向 /admin/login?redirect=%2Fm%2F，
  // 手机点一下就被带到网站后台登录页，登录成功后直接进后台 —— 移动端绝不允许
  // 出现管理员入口。现在只跳本机配对页，配对是唯一入口。
  const gateLogin = $('gate-login');
  if (gateLogin) {
    gateLogin.addEventListener('click', () => {
      runtime.binding = null;
      showPair('manual');
    });
  }

  // 手机自身断网：与「连不上桌面」区分开，原因写进诊断卡
  window.addEventListener('online', () => {
    if (runtime.binding) retryConnection();
  });
  window.addEventListener('offline', () => {
    runtime.conn.transition(CONN.OFFLINE, { reason: 'device_offline' });
  });

  // 页面被切走时立刻落盘，避免移动端回收进程丢上下文
  window.addEventListener('pagehide', () => saveHistory(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveHistory(true);
    // 回到前台重探一次：手机切网（Wi-Fi ↔ 4G）后基址可能变了；
    // 当前走中继时顺带探一次局域网直连，通了就静默切回（工单 §2.3）。
    else if (runtime.binding && document.visibilityState === 'visible') {
      upgradeToDirect().then((switched) => { if (!switched) refreshHome(false); });
    }
  });

  // 走中继期间每 60s 重探一次直连：用户从外面回到家（自动连上同一 Wi-Fi）后，
  // 不必重启 App 就能切回局域网直连（工单验收 #3）。只在可见时探，省电。
  setInterval(() => {
    if (document.visibilityState === 'visible') void upgradeToDirect();
  }, 60000);

  // http 下浏览器不注册 SW，用户会以为「添加到主屏幕」坏了。说清楚原因，别让人猜。
  if (!window.isSecureContext && el.insecure) el.insecure.classList.remove('hidden');
}

/** 主题切换后 canvas/条带需要重绘（颜色来自 CSS 变量） */
function renderBandsAll() {
  renderHome();
  renderWatch();
  if (runtime.stock) openStock(runtime.stock);
}

/* ============================================================
 * Service Worker
 * ============================================================ */

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const secure = location.protocol === 'https:'
    || ['localhost', '127.0.0.1'].includes(location.hostname);
  // 局域网 http 下浏览器不注册 SW（非安全上下文），PWA 安装能力会缺失，
  // 但页面本身照常可用 —— 不报错、不弹窗。
  if (!secure) return;
  navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch(() => {});
}

/* ============================================================
 * 启动
 * ============================================================ */

async function boot() {
  // 主题要最先就位：内联脚本已经写过一次，这里接管系统配色变化
  initTheme();
  await initI18n();
  runtime.brand = await loadBrand(runtime.locale);
  applyI18n();
  applyBrand();
  setupPurchaseEntry();

  // 先绑 UI，再订阅连接态：横幅/发送键/诊断卡都要能收到第一帧状态
  bindUI();
  runtime.conn.subscribe((snap) => updateConnUI(snap));
  renderMe();

  // 先定绑定，再读历史：历史键依赖 instance_id
  runtime.binding = loadBinding();
  let rebindRequired = false;
  if (runtime.binding) {
    // 先定「打哪台机器」：直连 → 中继。两条都不通只是网络问题，
    // 不能当鉴权失败处理（那会把用户逼去重新配对，白折腾）
    const route = await detectRoute();
    if (route.ok) {
      const hs = await handshake(runtime.binding, {
        challenge: apiUrl(API.authChallenge),
        verify: apiUrl(API.authVerify),
      });
      if (hs.ok) {
        runtime.binding = hs.binding;
        await loadAgentName();
      } else {
        // 2026-11-29 修复（假成功）：以前只有「终态鉴权错误」才清绑定，
        // 其它失败（超时/网络/验签异常）会保留绑定直接进界面，用户明明没配对成功
        // 却看到已进入应用。现在只要有绑定就必须握手通过才放行，否则一律回到配对页。
        console.debug('[boot] handshake failed, require re-pair:', hs.error);
        clearBinding();
        runtime.binding = null;
        rebindRequired = true;
      }
    }
  }

  runtime.history = loadHistory();
  renderThread();
  syncSendState();
  registerSW();
  initAsr();          // 异步探测语音资源，ready 才显示麦克风
  primeArtifacts();   // 历史产物标记为已见，避免被当成「本轮新生成」
  renderHome();
  renderWatch();
  renderDocsTab(false);

  if (rebindRequired) {
    await setupPairing();
    showPair('expired');
    return;
  }

  if (runtime.binding) {
    enterApp();
    return;
  }

  // 未绑定：一律配对（2026-11-27 裁决，废除「管理员 cookie 同源旧路径」）。
  // 该兼容写于 PWA 由桌面端托管的假设下；现在 PWA 由服务器托管，同源 =
  // 服务器实例 ≠ 用户的桌面端——cookie 探测一旦通过，会话会静默打到
  // 服务器的客服 Agent（品牌/人设完全错位），违反本文件头「不静默连到
  // 别的实例」的铁律。配对是唯一入口；管理后台请用浏览器，不要用 App。
  await setupPairing();
  showPair('');
}

/* ============================================================
 * 连接状态页（启动失败的唯一出口）
 *
 * 桌面端冷启动实测 30 秒到数分钟（PG 崩溃恢复、插件加载），这段时间
 * 8084/8443 根本不在线。以前的做法是把异常原文糊在空白界面上 ——
 * 用户看到的是「Failed to fetch」「HTTP 502」这类没法行动的东西。
 *
 * 现在的做法：这里是等待页，不是错误页。
 *   1. 前两次失败静默快速重试（1.5s / 3s），大多数情况用户只会看到转场；
 *   2. 之后进入「正在等待桌面端」态，给出人话说明 + 两个可点出口；
 *   3. 后台每 8 秒继续自动重试，永不放弃 —— 桌面端起来后自己就进去了。
 * 界面上不出现错误码、端口号、英文异常。
 * ============================================================ */

const BOOT_RETRY = { attempt: 0, timer: 0 };
const BOOT_RETRY_DELAYS = [1500, 3000, 5000];

function clearBootTimer() {
  if (BOOT_RETRY.timer) { clearTimeout(BOOT_RETRY.timer); BOOT_RETRY.timer = 0; }
}

function hideEverythingForStatus() {
  if (el.boot) el.boot.classList.add('hidden');
  if (el.app) el.app.classList.add('hidden');
  if (el.gate) el.gate.classList.add('hidden');
  if (el.pair) el.pair.classList.add('hidden');
}

/** state: 'connecting'（还早，别打扰用户）| 'waiting'（需要用户看一眼） */
function showStatus(state) {
  if (!el.status) return;
  hideError();
  hideEverythingForStatus();
  el.status.classList.remove('hidden');
  const waiting = state === 'waiting';
  if (el.statusTitle) el.statusTitle.textContent = t(waiting ? 'status.waitTitle' : 'status.connecting');
  if (el.statusDesc) el.statusDesc.textContent = t(waiting ? 'status.waitDetail' : 'status.connectingDetail');
  if (el.statusRetry) el.statusRetry.classList.toggle('hidden', !waiting);
  if (el.statusRepair) el.statusRepair.classList.toggle('hidden', !waiting);
}

function hideStatus() {
  if (el.status) el.status.classList.add('hidden');
}

let bootPromise = null;

/** 可重入的启动入口：失败不抛给页面，转成状态页 + 定时重试。 */
function start() {
  if (bootPromise) return bootPromise;
  clearBootTimer();
  bootPromise = (async () => {
    try {
      await boot();
      BOOT_RETRY.attempt = 0;
      hideStatus();
    } catch (err) {
      // 细节只进控制台（DevTools / adb logcat 可查），绝不进界面
      console.warn('[boot] retry', BOOT_RETRY.attempt + 1, err && (err.message || err));
      BOOT_RETRY.attempt += 1;
      showStatus(BOOT_RETRY.attempt >= 2 ? 'waiting' : 'connecting');
      const delay = BOOT_RETRY_DELAYS[BOOT_RETRY.attempt - 1] || 8000;
      clearBootTimer();
      BOOT_RETRY.timer = setTimeout(() => { hideStatus(); start(); }, delay);
    } finally {
      bootPromise = null;
    }
  })();
  return bootPromise;
}

// 全局异常同样只进控制台：页面已经能用的前提下，不该因为一个异步异常
// 弹出一句没人看得懂的话。
window.addEventListener('unhandledrejection', (e) => {
  console.warn('[app] unhandled rejection', e && e.reason);
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
});
window.addEventListener('error', (e) => {
  console.warn('[app] error', e && e.message);
});

start();
