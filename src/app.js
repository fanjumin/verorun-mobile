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
 * ============================================================ */

const APP_VERSION = '0.1.0';

const API = {
  brand: '/m/brand',
  i18n: (locale) => `/m/i18n/${encodeURIComponent(locale)}.json`,
  chatStream: '/admin/agent-matrix/chat/stream',
  chatCancel: '/admin/agent-matrix/agent/cancel',
  authProbe: '/admin/agent-matrix/chat/history',
  login: '/admin/login?redirect=%2Fm%2F',
};

const STORAGE = {
  history: 'verorun.mobile.history.v1',
  locale: 'verorun.mobile.locale.v1',
};

const SUPPORTED_LOCALES = ['zh-CN', 'en'];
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
  btnSend: $('btn-send'),
  btnStop: $('btn-stop'),
  btnMenu: $('btn-menu'),
  sheet: $('sheet'),
  backdrop: $('sheet-backdrop'),
  offline: $('offline'),
  insecure: $('insecure'),
  errorBar: $('error-bar'),
  errorText: $('error-text'),
  errorClose: $('error-close'),
  metaFavicon: $('meta-favicon'),
  metaAppleIcon: $('meta-apple-touch-icon'),
};

/* ---------------- 运行时状态 ---------------- */
const runtime = {
  locale: 'zh-CN',
  dict: {},
  fallbackDict: {},
  brand: { ...NEUTRAL_BRAND },
  history: [],          // [{ role:'user'|'assistant', content:string }]
  busy: false,
  runId: null,
  abort: null,
  streaming: null,      // { bubble, buffer, rafId }
};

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

function normalizeLocale(tag) {
  if (!tag) return '';
  const low = String(tag).toLowerCase();
  if (low.startsWith('zh')) return 'zh-CN';
  if (low.startsWith('en')) return 'en';
  return '';
}

async function loadDict(locale) {
  try {
    const res = await fetch(API.i18n(locale), { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } catch (_) {
    return null;
  }
}

async function initI18n() {
  runtime.locale = pickLocale();
  const [main, fallback] = await Promise.all([
    loadDict(runtime.locale),
    runtime.locale === 'en' ? Promise.resolve(null) : loadDict('en'),
  ]);
  runtime.dict = main || {};
  runtime.fallbackDict = fallback || (runtime.locale === 'en' ? runtime.dict : {});
  document.documentElement.lang = runtime.locale;
}

/** 取文案。缺 key 时退到英文，再退到 key 本身（宁可露出 key，也不要空白）。 */
function t(key, vars) {
  const raw = runtime.dict[key] ?? runtime.fallbackDict[key] ?? key;
  if (!vars) return raw;
  return String(raw).replace(/\{(\w+)\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m);
}

function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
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

/* ============================================================
 * 品牌
 * ============================================================ */

async function loadBrand(locale) {
  try {
    const res = await fetch(`${API.brand}?locale=${encodeURIComponent(locale)}`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    return { ...NEUTRAL_BRAND, ...data, icons: (data && data.icons) || {} };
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
  setMeta('name', 'theme-color', brand.theme_color || NEUTRAL_BRAND.theme_color);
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
  if (!brand.description) el.brandDesc.classList.add('hidden');

  const root = document.documentElement.style;
  root.setProperty('--brand', brand.theme_color || NEUTRAL_BRAND.theme_color);
  root.setProperty('--brand-ink', inkFor(brand.theme_color));
  // 只写 --bg-brand：--bg 由 CSS 决定（深色模式下必须是深色，不能被品牌浅色压掉）
  if (brand.background_color) root.setProperty('--bg-brand', brand.background_color);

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

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE.history);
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
      localStorage.setItem(STORAGE.history, JSON.stringify(trimmed));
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
 * 渲染
 * ============================================================ */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 行内标记：`code` / **bold** / *em* / [text](http…) */
function renderInline(src) {
  const codes = [];
  let out = escapeHtml(src);
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return out;
}

/** 块级渲染：标题 / 列表 / 引用 / 分割线 / 段落。未闭合的代码块按代码块渲染（流式安全）。 */
function renderMarkdown(src) {
  const segments = String(src).split('```');
  let html = '';
  segments.forEach((segment, index) => {
    if (index % 2 === 1) {
      const nl = segment.indexOf('\n');
      const body = nl >= 0 ? segment.slice(nl + 1) : segment;
      html += `<pre><code>${escapeHtml(body.replace(/\n$/, ''))}</code></pre>`;
    } else {
      html += renderBlocks(segment);
    }
  });
  return html;
}

function renderBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let para = [];
  let list = null;

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    out.push(`<${list.type}>${list.items.map((i) => `<li>${renderInline(i)}</li>`).join('')}</${list.type}>`);
    list = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { flushPara(); flushList(); continue; }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara(); flushList();
      const level = Math.min(heading[1].length, 3);
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      if (!list || list.type !== 'ul') { flushList(); list = { type: 'ul', items: [] }; }
      list.items.push(bullet[1]);
      continue;
    }

    const ordered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushPara();
      if (!list || list.type !== 'ol') { flushList(); list = { type: 'ol', items: [] }; }
      list.items.push(ordered[2]);
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      flushPara(); flushList();
      out.push('<hr>');
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara(); flushList();
      out.push(`<blockquote>${renderInline(quote[1])}</blockquote>`);
      continue;
    }

    flushList();
    para.push(line);
  }

  flushPara();
  flushList();
  return out.join('');
}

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

function appendMessage(role, text) {
  hideEmpty();
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  wrap.appendChild(bubble);
  el.thread.appendChild(wrap);

  if (role === 'user') {
    bubble.textContent = text;
  } else {
    bubble.innerHTML = renderMarkdown(text);
  }
  return bubble;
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
  runtime.history.forEach((msg) => appendMessage(msg.role, msg.content));
  scrollToBottom(false);
}

/* ============================================================
 * 错误提示
 * ============================================================ */

function showError(text) {
  el.errorText.textContent = text;
  el.errorBar.classList.remove('hidden');
}

function hideError() {
  el.errorBar.classList.add('hidden');
}

/* ============================================================
 * 发送 / 流式接收
 * ============================================================ */

function syncSendState() {
  const hasText = el.input.value.trim().length > 0;
  el.btnSend.disabled = runtime.busy || !hasText;
  el.btnStop.classList.toggle('hidden', !runtime.busy);
  el.btnSend.classList.toggle('hidden', runtime.busy);
}

function setBusy(busy) {
  runtime.busy = busy;
  syncSendState();
}

async function submit() {
  const text = el.input.value.trim();
  if (!text || runtime.busy) return;

  hideError();
  el.input.value = '';
  autoGrow();
  syncSendState();

  runtime.history.push({ role: 'user', content: text });
  appendMessage('user', text);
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
    const res = await fetch(API.chatStream, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify({ message: text, history: priorTurns }),
      signal: runtime.abort.signal,
    });

    if (res.status === 401 || res.status === 403) {
      showGate();
      return;
    }
    if (!res.ok || !res.body) {
      let detail = '';
      try {
        const data = await res.json();
        detail = data && (data.error || data.message) || '';
      } catch (_) {}
      throw new Error(detail || `HTTP ${res.status}`);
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
    } else {
      showError((err && err.message) || t('error.generic'));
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
      showError(String(parsed.message || t('error.generic')));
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
      await fetch(API.chatCancel, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ run_id: runId }),
      });
    } catch (_) { /* 取消失败也要断流，避免前端一直转 */ }
  }
  if (runtime.abort) runtime.abort.abort();
}

/* ============================================================
 * 登录态
 * ============================================================ */

function showGate() {
  el.boot.classList.add('hidden');
  el.app.classList.add('hidden');
  el.gate.classList.remove('hidden');
}

async function checkAuth() {
  try {
    const res = await fetch(API.authProbe, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    return res.status !== 401 && res.status !== 403;
  } catch (_) {
    // 网络异常不代表未登录，交给后续请求报错
    return true;
  }
}

/* ============================================================
 * 交互绑定
 * ============================================================ */

function autoGrow() {
  const node = el.input;
  node.style.height = 'auto';
  node.style.height = `${Math.min(node.scrollHeight, window.innerHeight * 0.34)}px`;
}

function openSheet() {
  el.sheet.classList.remove('hidden');
  el.backdrop.classList.remove('hidden');
  el.btnMenu.setAttribute('aria-expanded', 'true');
}

function closeSheet() {
  el.sheet.classList.add('hidden');
  el.backdrop.classList.add('hidden');
  el.btnMenu.setAttribute('aria-expanded', 'false');
}

function bindUI() {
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

  el.btnMenu.addEventListener('click', () => {
    el.sheet.classList.contains('hidden') ? openSheet() : closeSheet();
  });
  el.backdrop.addEventListener('click', closeSheet);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });

  $('btn-new').addEventListener('click', () => {
    closeSheet();
    if (!runtime.history.length) return;
    if (!window.confirm(t('notice.newChatConfirm'))) return;
    runtime.history = [];
    saveHistory(true);
    renderThread();
    showError(t('notice.newChatDone'));
    setTimeout(hideError, 1600);
  });

  $('btn-about').addEventListener('click', () => {
    closeSheet();
    window.alert(t('notice.about', {
      name: runtime.brand.name || runtime.brand.short_name || '',
      version: APP_VERSION,
    }));
  });

  $('btn-reload').addEventListener('click', () => {
    closeSheet();
    location.reload();
  });

  $('gate-login').setAttribute('href', API.login);

  window.addEventListener('online', () => el.offline.classList.add('hidden'));
  window.addEventListener('offline', () => el.offline.classList.remove('hidden'));

  // 页面被切走时立刻落盘，避免移动端回收进程丢上下文
  window.addEventListener('pagehide', () => saveHistory(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveHistory(true);
  });

  if (!navigator.onLine) el.offline.classList.remove('hidden');

  // http 下浏览器不注册 SW，用户会以为「添加到主屏幕」坏了。说清楚原因，别让人猜。
  if (!window.isSecureContext) el.insecure.classList.remove('hidden');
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
  await initI18n();
  runtime.brand = await loadBrand(runtime.locale);
  applyI18n();
  applyBrand();

  runtime.history = loadHistory();
  renderThread();
  bindUI();
  syncSendState();
  registerSW();

  const authed = await checkAuth();
  if (!authed) { showGate(); return; }

  el.boot.classList.add('hidden');
  el.gate.classList.add('hidden');
  el.app.classList.remove('hidden');
  // 显示后再量高度：隐藏状态下 scrollHeight 为 0，会让输入框初始高度算错
  autoGrow();
  if (runtime.history.length) scrollToBottom(false);
}

boot().catch((err) => {
  // 启动阶段失败也要让人看见，不能停在转圈
  el.boot.classList.add('hidden');
  el.app.classList.remove('hidden');
  showError((err && err.message) || 'boot failed');
});
