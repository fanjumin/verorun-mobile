/* ============================================================
 * 存储三级清理（工单 W-20261129-01 T6）
 *
 * 只清「本机可重建」的数据，任何一级都不碰：
 *   - localStorage 里的配对记录（verorun.mobile.binding.v1）
 *   - IndexedDB 里的 Ed25519 私钥（verorun-mobile-keys）
 * 这两样只在用户主动解绑时由 binding.js 删除。
 *
 * 分级（由轻到重，后者包含前者）：
 *   light    离线快照（overview 预览数据，联网即可重建）
 *   standard 快照 + 会话历史（历史删了不可恢复，所以单独一级）
 *   deep     再清壳与语音模型缓存（CacheStorage，下次打开重新下载）
 *
 * 本模块只做数据操作，不碰 DOM；文案与确认框由调用方负责。
 * ============================================================ */

/** 清理级别，顺序即「由轻到重」。 */
export const LEVELS = Object.freeze(['light', 'standard', 'deep']);

const BINDING_KEY = 'verorun.mobile.binding.v1';
const HISTORY_PREFIX = 'verorun.mobile.history.v2';
const HISTORY_LEGACY = 'verorun.mobile.history.v1';
const SNAPSHOT_PREFIX = 'verorun.mobile.overview.snapshot.v1';
const CACHE_PREFIX = 'verorun-mobile-';

/** localStorage 里以 prefix 开头的键。隐私模式下返回空数组。 */
function keysMatching(prefix) {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) out.push(key);
    }
  } catch (_) { /* 隐私模式：没有可清的东西 */ }
  return out;
}

function hasKey(key) {
  try {
    return localStorage.getItem(key) !== null;
  } catch (_) {
    return false;
  }
}

function bytesOf(keys) {
  let total = 0;
  for (const key of keys) {
    try {
      total += (localStorage.getItem(key) || '').length;
    } catch (_) { /* 隐私模式 */ }
  }
  return total;
}

function historyKeys() {
  const keys = keysMatching(HISTORY_PREFIX);
  if (hasKey(HISTORY_LEGACY)) keys.push(HISTORY_LEGACY);
  return keys;
}

/**
 * 本机可清理数据的分类体积（UTF-16 字符数近似字节，仅用于展示）。
 * @returns {{historyBytes:number, historyCount:number,
 *            snapshotBytes:number, snapshotCount:number}}
 */
export function localStats() {
  const hKeys = historyKeys();
  let historyCount = 0;
  for (const key of hKeys) {
    try {
      const arr = JSON.parse(localStorage.getItem(key) || '[]');
      if (Array.isArray(arr)) historyCount += arr.length;
    } catch (_) { /* 坏数据按 0 条算，清理时照样删 */ }
  }
  const sKeys = keysMatching(SNAPSHOT_PREFIX);
  return {
    historyBytes: bytesOf(hKeys),
    historyCount,
    snapshotBytes: bytesOf(sKeys),
    snapshotCount: sKeys.length,
  };
}

/**
 * 浏览器给出的整体占用与配额（含 CacheStorage / IndexedDB）。
 * 不支持时返回 0，调用方据此隐藏数字，不要编。
 * @returns {Promise<{usage:number, quota:number}>}
 */
export async function usage() {
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const { usage: used, quota } = await navigator.storage.estimate();
      return { usage: Number(used) || 0, quota: Number(quota) || 0 };
    }
  } catch (_) { /* 老内核不支持 */ }
  return { usage: 0, quota: 0 };
}

/** 删掉本应用注册的 CacheStorage（壳、语音模型、运行时回填都在里面）。 */
async function clearShellCaches() {
  if (typeof caches === 'undefined') return 0;
  const keys = await caches.keys();
  const mine = keys.filter((key) => key.startsWith(CACHE_PREFIX));
  await Promise.all(mine.map((key) => caches.delete(key)));
  return mine.length;
}

function removeKeys(keys) {
  let freed = 0;
  for (const key of keys) {
    if (key === BINDING_KEY) continue; // 双保险：绑定记录永不在清理白名单内
    freed += bytesOf([key]);
    try {
      localStorage.removeItem(key);
    } catch (_) { /* 隐私模式 */ }
  }
  return freed;
}

/**
 * 按级别清理本机可重建数据。
 * @param {'light'|'standard'|'deep'} level
 * @returns {Promise<{level:string, freed:number, localFreed:number,
 *                    caches:number, usage:{usage:number, quota:number}}>}
 */
export async function clearLevel(level) {
  if (!LEVELS.includes(level)) {
    throw new Error(`unknown storage level: ${level}`);
  }
  const before = await usage();

  let localFreed = 0;
  // 三级都清快照：它是最容易重建的预览数据
  localFreed += removeKeys(keysMatching(SNAPSHOT_PREFIX));

  if (level === 'standard' || level === 'deep') {
    localFreed += removeKeys(historyKeys());
  }

  let clearedCaches = 0;
  if (level === 'deep') {
    clearedCaches = await clearShellCaches();
  }

  const after = await usage();
  // 浏览器配额统计有延迟，取差值与本机字节数的较大者，避免显示「已释放 0」
  const freed = Math.max(localFreed, before.usage - after.usage);
  return { level, freed, localFreed, caches: clearedCaches, usage: after };
}
