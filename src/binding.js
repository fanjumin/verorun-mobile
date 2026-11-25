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
 * Ed25519 双引擎（2026-11-25 用户裁决：局域网 http 场景配对码必须可用）：
 *  - 首选 WebCrypto（https 安全上下文，Chrome/Edge 137+、Safari 17+）：
 *    私钥以 non-extractable CryptoKey 存 IndexedDB，JS 读不出原始字节。
 *  - 降级 tweetnacl（src/vendor/tweetnacl.min.js，纯 JS 全局 nacl）：
 *    http://192.168.x.x 不是安全上下文，crypto.subtle 整个不可用 —— 不是
 *    浏览器太旧，是规范禁用。降级引擎与 WebCrypto 产出完全同构（标准
 *    Ed25519：32 字节公钥 / 64 字节签名），服务端验签无感。代价是私钥以
 *    字节存 IndexedDB（可被同源脚本读出）—— 只在无安全上下文时启用，
 *    且该场景本就是明文 http 直连，威胁模型以内网攻击者为主，签名能力
 *    （防 token 复制到其他设备重放）不因实现方式打折。
 * 不支持任何引擎的老浏览器不开配对入口（宁可明确说「浏览器太旧」）。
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

/** WebCrypto 可用性：需要 secure context（http://192.168.x.x 下是 false）。 */
function webCryptoReady() {
  return Boolean(window.crypto && window.crypto.subtle && window.isSecureContext);
}

/** 降级引擎：纯 JS tweetnacl（index.html 同步注入，全局 nacl）。 */
function naclReady() {
  return Boolean(window.nacl && window.nacl.sign && window.nacl.sign.keyPair);
}

/** 把 PKCS8 字节重新 import 成可签名的私钥；失败返回 null（调用方降级）。 */
async function importPkcs8(pkcs8B64) {
  try {
    const raw = b64ToBytes(pkcs8B64);
    try {
      return await crypto.subtle.importKey('pkcs8', raw, { name: 'Ed25519' }, false, ['sign']);
    } catch (_) {
      return await crypto.subtle.importKey('pkcs8', raw, 'Ed25519', false, ['sign']);
    }
  } catch (_) {
    return null;
  }
}

/**
 * 生成或取出本机密钥对。返回 { pubkey: base64, supported: boolean }。
 *
 * 2026-11-25 关键修复：私钥一律以 **PKCS8 字节（base64）** 存 IndexedDB，
 * 不再直接存 CryptoKey 对象。
 *
 * 原因：CryptoKey 依赖结构化克隆，部分 Android WebView 上 put 看似成功、
 * get 回来却是 undefined —— 于是每次启动都判成「没有密钥」并生成新的一对。
 * 后果是灾难性的连锁反应：
 *   配对时用 pubkey A 建绑定 → 重载后生成 pubkey B → 握手验签对不上
 *   → boot() 判成终态鉴权失败 → clearBinding() → 又被弹回配对页。
 * 用户侧表现就是「配上了，一重开又没了」「点连接没反应」「怎么都进不去」。
 * 实测证据：同一台 Android 在库里留下 4 个不同 pubkey（11:23/12:02/21:11/21:43）。
 *
 * 字节是可移植的，读回来 importKey 一次成本可忽略，换来密钥永久稳定。
 * 兼容旧格式：若库里是 CryptoKey（privateKey 字段），仍可直接使用。
 */
export async function ensureKeypair() {
  if (webCryptoReady()) {
    try {
      const existing = await idbGet(IDB_KEY);
      if (existing && existing.pubkey) {
        if (existing.pkcs8) {
          const key = await importPkcs8(existing.pkcs8);
          if (key) return { pubkey: existing.pubkey, supported: true };
        } else if (existing.privateKey) {
          // 旧格式（CryptoKey）：能读出来就继续用，下次写入时自动升级成 pkcs8
          return { pubkey: existing.pubkey, supported: true };
        }
      }
      // 生成可导出的一对，导出公钥原始字节与 PKCS8 私钥字节后只存字节。
      let pair;
      try {
        pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      } catch (_) {
        pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
      }
      const rawPub = await crypto.subtle.exportKey('raw', pair.publicKey);
      const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
      const pubkey = bytesToB64(rawPub);
      // 只落字节，不落 CryptoKey —— 见 ensureKeypair 里的说明
      await idbSet(IDB_KEY, { pubkey, pkcs8: bytesToB64(pkcs8) });
      return { pubkey, supported: true };
    } catch (_) { /* WebCrypto 失败落到下方 nacl 引擎 */ }
  }
  if (naclReady()) {
    try {
      const existing = await idbGet(IDB_KEY);
      if (existing && existing.pubkey && existing.secretKey) {
        return { pubkey: existing.pubkey, supported: true };
      }
      const kp = window.nacl.sign.keyPair();
      const pubkey = bytesToB64(kp.publicKey);
      await idbSet(IDB_KEY, { pubkey, secretKey: bytesToB64(kp.secretKey) });
      return { pubkey, supported: true };
    } catch (_) { /* 落到底部「不支持」 */ }
  }
  return { pubkey: '', supported: false };
}

/** 用本机私钥签 nonce（UTF-8 字节），返回 base64 签名。 */
export async function signNonce(nonce) {
  const stored = await idbGet(IDB_KEY);
  const msg = new TextEncoder().encode(String(nonce || ''));
  if (stored && webCryptoReady()) {
    // 新格式存 pkcs8 字节，旧格式可能还是 CryptoKey；两者都要能签
    let key = stored.privateKey || null;
    if (!key && stored.pkcs8) key = await importPkcs8(stored.pkcs8);
    if (key) {
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, msg);
      return bytesToB64(sig);
    }
  }
  if (stored && stored.secretKey && naclReady()) {
    return bytesToB64(window.nacl.sign.detached(msg, b64ToBytes(stored.secretKey)));
  }
  throw new Error('no-keypair');
}

export async function forgetKeypair() {
  try { await idbDel(IDB_KEY); } catch (_) { /* 清不掉也不影响下次生成 */ }
}

/* ---------------- 网络 ---------------- */

/**
 * 带超时的 POST。
 *
 * 2026-11-25 教训：原先没有 signal，fetch 默认无超时。桌面端内核在跑插件迁移
 * 或恰好重启时，TCP 能连上但服务端迟迟不响应，请求就无限挂着 —— 按钮只变成
 * 禁用态、文案不变、永不返回，用户看到的就是「点了没反应」。而用户以为没反应
 * 就会再点，配对码是一次性的，第二次必然 400，于是又变成「配对失败」。
 *
 * 所以超时必须短于人的耐心，且失败要能被上层区分成「超时」与「连不上」。
 * @returns {Promise<{res:object, data:any, netError?:string}>}
 */
async function postJSON(url, body, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body || {}),
      cache: 'no-store',
      signal: ctrl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* 非 JSON 响应 */ }
    return { res, data };
  } catch (err) {
    // 超时 / 连接被拒 / 证书不受信 / DNS 失败都到这里，必须让上层看见
    const aborted = err && (err.name === 'AbortError' || err.code === 20);
    return { res: { ok: false, status: 0 }, data: null, netError: aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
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
  const { res, data, netError } = await postJSON(url, {
    code: String(code || '').trim(),
    device_name: deviceName || 'mobile',
    pubkey: key.pubkey,
  });
  if (netError) return { ok: false, error: netError };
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
  // 保存失败必须显式失败：saveBinding 走 localStorage，WebView 隐私模式 /
  // 配额满 / 被策略禁用时 setItem 会抛异常。原先忽略返回值 → 绑定只在内存里，
  // 配对成功的下一次 location.reload() 就把绑定丢了，用户被弹回配对页，
  // 表现为「配了无数次，永远进不去」。
  if (!saveBinding(binding)) return { ok: false, error: 'storage_failed' };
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
  if (chal.netError) return { ok: false, error: chal.netError };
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
  if (ver.netError) return { ok: false, error: ver.netError };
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
  if (!saveBinding(next)) return { ok: false, error: 'storage_failed' };
  return { ok: true, binding: next };
}
