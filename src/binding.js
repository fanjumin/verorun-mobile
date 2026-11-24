/* ============================================================
 * VeroRun Mobile — 设备绑定
 *
 * 一台手机只绑一台桌面端，且**换一台就必须失败**（工单 §1.2）：
 *  - 绑定记录里存 instance_id，每次握手把它带回服务端比对；
 *  - 服务端也把 instance_id 写进 token，两边都对不上就明确报错；
 *  - 本地历史按 instance_id 分开存，重绑后看不到上一台的对话。
 *
 * Ed25519 的用法（工单 P0「要求 2」，2026-11-23 裁决）：
 *  - 配对时生成一对密钥，**公钥交给桌面端登记**，私钥留在这台手机；
 *  - 每次启动拿一次性 nonce 签名，服务端验签 —— token 被复制到别的设备
 *    也过不了握手（nonce 一次性消费，抓到签名也重放不了）；
 *  - 私钥以 non-extractable CryptoKey 形式存 IndexedDB：JS 读不出原始字节，
 *    导出也就无从谈起。浏览器清数据 = 私钥丢失 = 必须重新配对，这正是
 *    「重装 = 重绑」的产品语义。
 *
 * 零依赖：只用 WebCrypto。Ed25519 在 Chrome/Edge 137+、Safari 17+ 可用；
 * 不支持的老浏览器不开配对入口（宁可明确说「浏览器太旧」，也不做没有
 * 签名能力的降级 —— 那样 token 泄露即可冒用，与要求 2 冲突）。
 * ============================================================ */

const STORE_KEY = 'verorun.mobile.binding.v1';
const IDB_NAME = 'verorun-mobile-keys';
const IDB_STORE = 'keys';
const IDB_KEY = 'ed25519';

/* ---------------- base64 ---------------- */

function bytesToB64(bytes) {
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/* ---------------- 绑定记录（localStorage） ---------------- */

export function loadBinding() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.instance_id || !obj.device_token) return null;
    return obj;
  } catch (_) {
    return null;
  }
}

export function saveBinding(binding) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(binding));
    return true;
  } catch (_) {
    return false;
  }
}

export function clearBinding() {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch (_) { /* 隐私模式忽略 */ }
}

/* ---------------- IndexedDB：存不可导出的私钥 ---------------- */

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('no-idb')); return; }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb-open-failed'));
  });
}

function idbGet(key) {
  return idbOpen().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('idb-get-failed'));
  }));
}

function idbSet(key, value) {
  return idbOpen().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('idb-set-failed'));
  }));
}

function idbDel(key) {
  return idbOpen().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('idb-del-failed'));
  }));
}

/* ---------------- Ed25519 ---------------- */

/** 生成或取出本机密钥对。返回 { pubkey: base64, supported: boolean }。 */
export async function ensureKeypair() {
  if (!(window.crypto && window.crypto.subtle && window.isSecureContext)) {
    return { pubkey: '', supported: false };
  }
  try {
    const existing = await idbGet(IDB_KEY);
    if (existing && existing.pubkey && existing.privateKey) {
      return { pubkey: existing.pubkey, supported: true };
    }
    // 先生成可导出的一对，拿到公钥原始字节后立刻把私钥重导为不可导出，
    // 只把 CryptoKey 存进 IndexedDB —— 私钥原始字节不落任何可读存储。
    let pair;
    try {
      pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    } catch (_) {
      pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    }
    const rawPub = await crypto.subtle.exportKey('raw', pair.publicKey);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
    let privateKey;
    try {
      privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
    } catch (_) {
      privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
    }
    const pubkey = bytesToB64(rawPub);
    await idbSet(IDB_KEY, { pubkey, privateKey });
    return { pubkey, supported: true };
  } catch (_) {
    return { pubkey: '', supported: false };
  }
}

/** 用本机私钥签 nonce（UTF-8 字节），返回 base64 签名。 */
export async function signNonce(nonce) {
  const stored = await idbGet(IDB_KEY);
  if (!stored || !stored.privateKey) throw new Error('no-keypair');
  const sig = await crypto.subtle.sign(
    { name: 'Ed25519' }, stored.privateKey, new TextEncoder().encode(String(nonce || '')));
  return bytesToB64(sig);
}

export async function forgetKeypair() {
  try { await idbDel(IDB_KEY); } catch (_) { /* 清不掉也不影响下次生成 */ }
}

/* ---------------- 网络 ---------------- */

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body || {}),
    cache: 'no-store',
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* 非 JSON 响应 */ }
  return { res, data };
}

/**
 * 规范化用户填的地址。
 * 手机键盘上用户不会想打 `https://`，所以没写协议时默认补 https（局域网网关
 * tools/lan_gateway.py 就是 https）。写成 http 的（本机 8081 直连）保持原样。
 * @returns {string} 去掉结尾斜杠的基址；空串表示「同源」
 */
export function normalizeBase(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(withScheme);
    return `${u.protocol}//${u.host}`;
  } catch (_) {
    return '';
  }
}

/**
 * 认领配对码：登记公钥，换回设备 token 与本机 instance_id。
 *
 * `base` 是用户填的「桌面端地址」。它同时决定两件事：
 *   1. 直连基址（在家/同局域网时用）；
 *   2. 是否记下中继基址 —— 如果配对页本身就是从**中转域名**打开的
 *      （https://<relay-domain>/m/），而直连基址指向家里，那么出口在外网时
 *      只能走 `${页面源}/relay/i/<instance_id>`。
 *
 * `relay` 是扫码时直接得到的中转基址（已带 /relay/i/<instance_id>）。它必须
 * 用原样记录：中转只按 instance_id 路由，只留 origin 会打到中转机自己。
 * @returns {Promise<{ok:boolean, error?:string, binding?:object}>}
 */
export async function pairWithCode({ code, deviceName, url, base, relay }) {
  const key = await ensureKeypair();
  if (!key.supported || !key.pubkey) return { ok: false, error: 'no_ed25519' };
  const { res, data } = await postJSON(url, {
    code: String(code || '').trim(),
    device_name: deviceName || 'mobile',
    pubkey: key.pubkey,
  });
  if (!res.ok || !data || !data.success) {
    return { ok: false, error: (data && data.error) || `HTTP ${res.status}` };
  }
  const d = data.data || {};
  const directBase = normalizeBase(base);
  const explicitRelay = /^https?:\/\//i.test(String(relay || ''))
    ? String(relay).replace(/\/+$/, '') : '';
  const binding = {
    instance_id: d.instance_id || '',
    binding_id: d.binding_id || '',
    device_token: d.device_token || '',
    device_name: d.device_name || deviceName || 'mobile',
    base: directBase,
    relay: explicitRelay,
    created_at: new Date().toISOString(),
  };
  // 只在「页面源 ≠ 直连源」且页面是 https 时才记中继：这说明用户是从中转域名
  // 打开 PWA、再指向家里的地址配对。反过来（在局域网网关里配对）不该凭空
  // 编出一个中继地址 —— 那台机器上根本没有 /relay/。
  const pageOrigin = location.origin;
  const directOrigin = directBase ? new URL(directBase).origin : pageOrigin;
  if (!binding.relay && binding.instance_id && pageOrigin !== directOrigin
      && location.protocol === 'https:') {
    binding.relay = `${pageOrigin}/relay/i/${binding.instance_id}`;
  }
  saveBinding(binding);
  return { ok: true, binding };
}

/**
 * 握手：拿 nonce → 本地签名 → 服务端验签。
 * 通过时服务端回一个 1 天期的短期 token 与它自己的 instance_id，
 * 两边 instance_id 必须一致，否则明确失败（绝不静默连上）。
 * @returns {Promise<{ok:boolean, error?:string, binding?:object}>}
 */
export async function handshake(binding, endpoints) {
  if (!binding || !binding.binding_id) return { ok: false, error: 'no_binding' };

  const chal = await postJSON(endpoints.challenge, { binding_id: binding.binding_id });
  if (!chal.res.ok || !chal.data || !chal.data.success) {
    return { ok: false, error: (chal.data && chal.data.error) || `HTTP ${chal.res.status}` };
  }
  const { nonce, instance_id: serverIid } = chal.data.data || {};
  if (serverIid && binding.instance_id && serverIid !== binding.instance_id) {
    return { ok: false, error: 'instance_mismatch' };
  }

  let signature = '';
  try {
    signature = await signNonce(nonce);
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'sign_failed' };
  }

  const ver = await postJSON(endpoints.verify, {
    binding_id: binding.binding_id, nonce, signature,
  });
  if (!ver.res.ok || !ver.data || !ver.data.success) {
    return { ok: false, error: (ver.data && ver.data.error) || `HTTP ${ver.res.status}` };
  }
  const d = ver.data.data || {};
  if (d.instance_id && d.instance_id !== binding.instance_id) {
    return { ok: false, error: 'instance_mismatch' };
  }
  const next = Object.assign({}, binding, {
    device_token: d.device_token || binding.device_token,
    verified_at: new Date().toISOString(),
  });
  saveBinding(next);
  return { ok: true, binding: next };
}
