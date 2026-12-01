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
 * 按「直连 → 中继」顺序探，返回第一条走通的路（工单 W-20261129-05 §2.3）。
 *
 * 2026-11-29 裁决变更：同一 Wi-Fi 下手机先走**局域网直连代理**，直连不通才回落
 * 中继。理由：中继要绕「手机 → 公网 → 家里桌面 → 公网 → 手机」四段，同网时纯属
 * 浪费；而中继本身作为兜底仍在，外网行为不变。
 *
 * 探测预算：直连 700ms（局域网内正常 <50ms，700ms 已很宽松），中继 1500ms
 * （公网往返 + 服务器转发）。直连探测失败不会拖慢中继路径太久。
 *
 * @returns {Promise<{ok:boolean, base:string, via:'direct'|'relay'|'', latency:number, degraded:boolean}>}
 */
export async function resolveRoute(binding, opts = {}) {
  const directTimeout = opts.directTimeout || opts.timeout || 700;
  const relayTimeout = opts.relayTimeout || opts.timeout || 1500;
  const degradedMs = opts.degradedMs || 1500;
  const iid = (binding && binding.instance_id) || '';
  const home = (binding && (binding.home || binding.base)) || '';
  const relay = (binding && binding.relay) || '';

  const candidates = [];
  if (home) {
    candidates.push({ base: home, via: 'direct', timeout: directTimeout });
  }
  if (relay && relay !== home) {
    candidates.push({ base: relay, via: 'relay', timeout: relayTimeout });
  }
  if (!home) {
    if (!relay) {
      // 同源安装：PWA 由桌面端自己托管（admin/static/mobile/ 或 /m/），
      // 绑定里没有单独记地址。此时 base = '' 就是「本站」，必须探一次，
      // 否则候选为空 → 永远判定不可达，界面会一边显示数据一边说连不上。
      candidates.push({ base: '', via: 'direct', timeout: directTimeout });
    } else {
      // 只有 relay 的老绑定：同源作为最后兜底（instance_id 校验会挡住
      // 「服务器自己的内核」，不会静默连错实例）。
      candidates.push({ base: '', via: 'direct', timeout: directTimeout });
    }
  }

  let lastLatency = 0;
  for (const c of candidates) {
    const out = await probeBase(c.base, iid, c.timeout);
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

/** 是否局域网地址（界面文案「局域网直连」判定；也可用于诊断卡）。 */
export function isLanBase(base) {
  let host = '';
  try {
    host = new URL(base).hostname;
  } catch (_) {
    return false;
  }
  if (!host) return false;
  if (host === 'localhost') return false;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const m = /^172\.(\d{1,3})\./.exec(host);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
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
