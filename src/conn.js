/* ============================================================
 * 连接态机（五态）
 *
 *   connecting  启动/重探中
 *   direct      局域网或公网直连可达
 *   relay       直连不可达，走 tarka.cn 中继可达
 *   degraded    可达但慢（探测 RTT 超阈值），或部分接口失败
 *   offline     直连与中继都不通
 *
 * 为什么不用一个 boolean：
 *   「连不上桌面」和「手机没网」是两件事，处置方式也不同——
 *   前者要重探/检查桌面端，后者只需等网络恢复。混成一个 offline
 *   会把用户引到错误的操作上（方案 §5.4「断连 ≠ offline」）。
 *
 * 本模块只管状态与探测，不碰 DOM、不碰业务请求。
 * ============================================================ */

export const CONN = Object.freeze({
  CONNECTING: 'connecting',
  DIRECT: 'direct',
  RELAY: 'relay',
  DEGRADED: 'degraded',
  OFFLINE: 'offline',
});

/** 能发请求的态（degraded 仍可发，只是慢） */
export const ONLINE_STATES = new Set([CONN.DIRECT, CONN.RELAY, CONN.DEGRADED]);

export function isOnlineState(state) {
  return ONLINE_STATES.has(state);
}

/**
 * 探一个基址：能通、且 instance_id 对得上才算数。
 * 只认「同一台」——同名服务、路由器把地址分给了别的机器、手工改地址，
 * 全部在这里挡住。
 */
export async function probeBase(base, instanceId, timeout = 1200) {
  const prefix = String(base || '').replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const started = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  try {
    const res = await fetch(`${prefix}/m/instance`, {
      signal: ctrl.signal,
      cache: 'no-store',
      // 同源才带 cookie；跨源（中继/局域网 IP）靠 Authorization，带 cookie 会被拦
      credentials: prefix ? 'omit' : 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => null);
    const latency = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started,
    );
    if (!data || !data.instance_id) return { ok: false, status: 0, latency };
    if (instanceId && data.instance_id !== instanceId) {
      return { ok: false, status: 0, latency, mismatch: true };
    }
    return { ok: true, latency, instance: data };
  } catch (_) {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按「中继 → 直连」顺序探，返回第一条走通的路。
 * W8 路由策略（2026-11-25 裁决 Q2=A「有中继走中继，无则 LAN 直连」）：
 * 记了 relay 基址就先走中继，LAN 直连作 fail-over 兜底——中继服务器故障时
 * 同 WiFi 用户自动回落直连，不丢连接；只有没记 relay 基址的手机才以直连为首选。
 * @returns {Promise<{ok:boolean, base:string, via:'direct'|'relay'|'', latency:number, degraded:boolean}>}
 */
export async function resolveRoute(binding, opts = {}) {
  const timeout = opts.timeout || 1200;
  const degradedMs = opts.degradedMs || 1500;
  const iid = (binding && binding.instance_id) || '';
  const home = (binding && (binding.home || binding.base)) || '';
  const relay = (binding && binding.relay) || '';

  // Q2=A：中继优先，直连兜底（顺序即裁决语义，勿对调）。
  const candidates = [];
  if (relay && relay !== home) candidates.push({ base: relay, via: 'relay' });
  if (home) {
    candidates.push({ base: home, via: 'direct' });
  } else {
    // 同源安装：PWA 由桌面端自己托管（admin/static/mobile/ 或 /m/），
    // 绑定里没有单独记地址。此时 base = '' 就是「本站」，必须探一次，
    // 否则候选为空 → 永远判定不可达，界面会一边显示数据一边说连不上。
    // 注意：此分支下没有 relay 可言（同源即本站），直连是唯一候选。
    candidates.push({ base: '', via: 'direct' });
  }

  let lastLatency = 0;
  for (const c of candidates) {
    const out = await probeBase(c.base, iid, timeout);
    if (out.ok) {
      return {
        ok: true,
        base: c.base,
        via: c.via,
        latency: out.latency || 0,
        degraded: (out.latency || 0) > degradedMs,
      };
    }
    if (out.latency) lastLatency = out.latency;
  }
  return { ok: false, base: home, via: '', latency: lastLatency, degraded: false };
}

/**
 * 状态机。只做「当前态 + 元信息 + 订阅」，切换逻辑由调用方决定，
 * 保证「什么情况下算断连」这一判断只有一处。
 */
export function createMachine(initial = CONN.CONNECTING) {
  const listeners = new Set();
  const meta = {
    via: '',          // direct | relay
    base: '',
    latency: 0,       // 最近一次探测 RTT（ms）
    checkedAt: 0,     // 最近一次探测完成时间
    lastSync: 0,      // 最近一次成功同步数据的时间
    reason: '',       // 进入当前态的原因（诊断卡展示用）
    instanceId: '',
  };
  let state = initial;
  let since = Date.now();

  function snapshot() {
    return { state, since, ...meta };
  }

  function transition(next, patch = {}) {
    if (!Object.values(CONN).includes(next)) return snapshot();
    Object.assign(meta, patch);
    meta.checkedAt = patch.checkedAt || Date.now();
    const changed = next !== state;
    state = next;
    if (changed) since = Date.now();
    const snap = snapshot();
    listeners.forEach((fn) => {
      try { fn(snap, changed); } catch (_) { /* 订阅者异常不影响状态 */ }
    });
    return snap;
  }

  function markSynced(at) {
    meta.lastSync = at || Date.now();
    listeners.forEach((fn) => {
      try { fn(snapshot(), false); } catch (_) { /* noop */ }
    });
  }

  function subscribe(fn) {
    listeners.add(fn);
    try { fn(snapshot(), true); } catch (_) { /* noop */ }
    return () => listeners.delete(fn);
  }

  return {
    transition,
    markSynced,
    subscribe,
    snapshot,
    get state() { return state; },
  };
}
