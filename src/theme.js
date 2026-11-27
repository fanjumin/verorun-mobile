/* ============================================================
 * 明暗主题控制器
 *
 * 三档：auto（跟随系统）/ light / dark。
 *  - 真正写到 <html data-theme="light|dark"> 上的永远是**解析后**的结果，
 *    CSS 因此只需要一套深色块，不必为「手动」和「跟随」各写一遍。
 *  - data-theme-mode 保留用户的选择，供设置页回显。
 *  - 首屏防闪烁由 index.html <head> 里的内联脚本负责：它在样式表之前
 *    就把 data-theme 写好了，这里只接管后续切换。
 *
 * 本模块不碰品牌色：theme-color 由 app.js 订阅 onThemeChange 后写入，
 * 因为只有它知道当前品牌的主色。
 * ============================================================ */

const KEY = 'verorun.mobile.theme.v1';
const MODES = ['auto', 'light', 'dark'];

const mq = (typeof window !== 'undefined' && window.matchMedia)
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

let mode = 'auto';
let resolved = 'light';
let brandColor = '';
const listeners = new Set();

function normalize(value) {
  const v = String(value || '').toLowerCase();
  return MODES.includes(v) ? v : 'auto';
}

function storedMode() {
  try {
    return normalize(localStorage.getItem(KEY) || '');
  } catch (_) {
    return 'auto';
  }
}

function resolve(m) {
  if (m === 'auto') return mq && mq.matches ? 'dark' : 'light';
  return m === 'dark' ? 'dark' : 'light';
}

/** meta[name=theme-color]：浅色用品牌色（与桌面/官网一致），深色用页面底色。 */
function paintMeta() {
  let color = brandColor;
  if (resolved === 'dark' || !color) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    color = bg || color;
  }
  if (!color) return;
  const node = document.querySelector('meta[name="theme-color"]');
  if (node) node.setAttribute('content', color);
}

function paint() {
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeMode = mode;
  // color-scheme 决定 UA 的滚动条、表单控件、下拉框配色；
  // 不跟着改的话，深色页面里会出现一条白滚动条
  root.style.colorScheme = resolved;
  paintMeta();
}

function emit(reason) {
  listeners.forEach((fn) => {
    try { fn({ mode, resolved, reason }); } catch (_) { /* 订阅者异常不影响主题 */ }
  });
}

/**
 * 应用主题。persist=true 时写本地存储（用户显式选择），
 * 系统配色变化触发时传 false，不覆盖用户的 auto 选择。
 */
export function applyTheme(next, opts = {}) {
  const wanted = normalize(next);
  const changedMode = wanted !== mode;

  mode = wanted;
  resolved = resolve(mode);
  if (opts.persist !== false) {
    try { localStorage.setItem(KEY, mode); } catch (_) { /* 隐私模式：本次会话生效 */ }
  }
  paint();
  emit(changedMode ? 'user' : 'system');
  return { mode, resolved };
}

export function initTheme() {
  mode = storedMode();
  resolved = resolve(mode);
  paint();
  if (mq) {
    const onChange = () => {
      // 只有 auto 需要跟随；手动档不受系统影响
      if (mode !== 'auto') return;
      resolved = resolve(mode);
      paint();
      emit('system');
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange);
  }
  return { mode, resolved };
}

/** 品牌色变化后重算 status bar 颜色 */
export function setBrandColor(hex) {
  brandColor = String(hex || '').trim();
  paintMeta();
}

export function themeMode() { return mode; }
export function resolvedTheme() { return resolved; }
export function themeModes() { return MODES.slice(); }

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
