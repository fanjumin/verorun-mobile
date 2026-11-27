/* ============================================================
 * 首页数据层：/m/api/overview（BFF 聚合）
 *
 * 设计原则（方案 §6）：
 *  1. 首屏只要一个请求。指数、今日研判、自选、未读角标、运行中的任务
 *     全部由桌面端聚合成一个 payload，手机不扇出多个请求。
 *  2. 后端没有这个端点时**不假装有数据**：返回 bff_missing，
 *     界面显示「桌面端版本较旧」并给重试入口，而不是空白或假数字。
 *  3. 成功结果落一份快照（localStorage），断连时首屏仍可读，
 *     并明确标注「离线快照 · N 分钟前」。
 *
 * 本模块不碰 DOM，请求函数由调用方注入（它带着设备 token 与基址）。
 * ============================================================ */

export const OVERVIEW_PATH = '/m/api/overview';
export const OVERVIEW_TTL = 45 * 1000;

const SNAPSHOT_KEY = 'verorun.mobile.overview.snapshot.v1';

/** 七档：0 强看多 … 6 强看空。阈值与桌面端 flex signal contract 对齐。 */
const BAND_CUTS = [60, 30, 10, -10, -30, -60];

export function bandIndex(score) {
  const n = Number(score) || 0;
  for (let i = 0; i < BAND_CUTS.length; i += 1) {
    if (n >= BAND_CUTS[i]) return i;
  }
  return 6;
}

function num(v, fallback = null) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v, fallback = '') {
  return typeof v === 'string' && v ? v : fallback;
}

/** 驱动因素的值：数字与「+2.4σ」「偏高」这类文本都要原样保留。 */
function driverValue(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v;
  return null;
}

/** 单行归一化。自选页复用：/m/api/watchlist 与 overview.watchlist 是同一套字段。 */
export function normalizeRow(row) {
  if (!row || typeof row !== 'object') return null;
  const score = num(row.directionScore ?? row.score, null);
  return {
    code: str(row.code || row.symbol),
    name: str(row.name),
    last: num(row.last ?? row.price, null),
    chg: num(row.chg ?? row.change_pct, null),
    score,
    confidence: num(row.confidence, null),
    derived: !!(row.derived || row.is_derived),
    dir: num(row.dir, null),
    bands: Array.isArray(row.bands) ? row.bands.slice(0, 7) : null,
    drivers: Array.isArray(row.drivers) ? row.drivers.slice(0, 6) : [],
    metrics: row.metrics && typeof row.metrics === 'object' ? row.metrics : null,
    spark: Array.isArray(row.spark) ? row.spark.slice(-40) : null,
  };
}

export function normalizeOverview(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const research = data.research && typeof data.research === 'object' ? data.research : null;
  return {
    asOf: str(data.as_of || data.asOf),
    indices: (Array.isArray(data.indices) ? data.indices : [])
      .map(normalizeRow).filter(Boolean).slice(0, 4),
    research: research ? {
      id: str(research.id),
      title: str(research.title),
      headline: str(research.headline || research.summary),
      score: num(research.directionScore ?? research.score, null),
      confidence: num(research.confidence, null),
      derived: !!research.derived,
      drivers: (Array.isArray(research.drivers) ? research.drivers : [])
        .map((d) => ({
          label: str(d && (d.label || d.name)),
          // 驱动因素的值不是数字：可能是「+2.4σ」「偏高」「32.4 亿」。
          // 之前统一 num() 会把这类值全部变成 null，界面就只剩一排「—」。
          value: driverValue(d && (d.value !== undefined && d.value !== null ? d.value : d.score)),
          tone: str(d && d.tone),
        })).filter((d) => d.label).slice(0, 4),
      job: research.job && typeof research.job === 'object' ? {
        id: str(research.job.id),
        state: str(research.job.state || research.job.status),
        progress: num(research.job.progress, null),
        title: str(research.job.title),
      } : null,
      created: str(research.created_at || research.createdAt),
    } : null,
    watchlist: (Array.isArray(data.watchlist) ? data.watchlist : [])
      .map(normalizeRow).filter(Boolean),
    unread: {
      mail: num(data.unread && data.unread.mail, 0) || 0,
      artifacts: num(data.unread && data.unread.artifacts, 0) || 0,
    },
    counts: {
      signals: num(data.counts && data.counts.signals, null),
      symbols: num(data.counts && data.counts.symbols, null),
    },
    bff: str(data.bff_version || data.version),
  };
}

function snapshotKey(instanceId) {
  return `${SNAPSHOT_KEY}:${instanceId || 'anon'}`;
}

export function readSnapshot(instanceId) {
  try {
    const raw = localStorage.getItem(snapshotKey(instanceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.data) return null;
    return { at: num(parsed.at, 0) || 0, data: normalizeOverview(parsed.data) };
  } catch (_) {
    return null;
  }
}

function writeSnapshot(instanceId, data) {
  try {
    localStorage.setItem(snapshotKey(instanceId), JSON.stringify({ at: Date.now(), data }));
  } catch (_) {
    // 配额满 / 隐私模式：下次启动重新拉一遍即可，不算错误
  }
}

/** 离线快照的体积与时间（设置页展示用）。没有快照返回 null。 */
export function snapshotStat(instanceId) {
  try {
    const raw = localStorage.getItem(snapshotKey(instanceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return { bytes: raw.length, at: num(parsed && parsed.at, 0) || 0 };
  } catch (_) {
    return null;
  }
}

/** 清掉当前实例的离线快照。只动快照键，不碰 binding / 私钥 / 会话历史。 */
export function clearSnapshot(instanceId) {
  try {
    localStorage.removeItem(snapshotKey(instanceId));
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 拉首屏数据。
 * @param {(path:string, init?:object)=>Promise<Response>} fetcher
 * @param {{instanceId?:string, force?:boolean, ttl?:number}} opts
 * @returns {Promise<{ok:boolean, data:object|null, stale:boolean, at:number,
 *                    error:''|'bff_missing'|'auth'|'network'|'bad_payload'}>}
 */
export async function loadOverview(fetcher, opts = {}) {
  const instanceId = opts.instanceId || '';
  const ttl = Number.isFinite(opts.ttl) ? opts.ttl : OVERVIEW_TTL;
  const snap = readSnapshot(instanceId);

  if (!opts.force && snap && Date.now() - snap.at < ttl) {
    return { ok: true, data: snap.data, stale: false, at: snap.at, error: '' };
  }

  let res;
  try {
    res = await fetcher(OVERVIEW_PATH, { headers: { Accept: 'application/json' } });
  } catch (_) {
    return {
      ok: false,
      data: snap ? snap.data : null,
      stale: !!snap,
      at: snap ? snap.at : 0,
      error: 'network',
    };
  }

  if (res.status === 404 || res.status === 405) {
    return {
      ok: false,
      data: snap ? snap.data : null,
      stale: !!snap,
      at: snap ? snap.at : 0,
      error: 'bff_missing',
    };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, data: snap ? snap.data : null, stale: !!snap, at: snap ? snap.at : 0, error: 'auth' };
  }
  if (!res.ok) {
    return {
      ok: false,
      data: snap ? snap.data : null,
      stale: !!snap,
      at: snap ? snap.at : 0,
      error: 'network',
    };
  }

  let body = null;
  try {
    body = await res.json();
  } catch (_) {
    return { ok: false, data: snap ? snap.data : null, stale: !!snap, at: snap ? snap.at : 0, error: 'bad_payload' };
  }

  // 内核统一包 {ok,data,error,meta}：兼容裸 payload 与包体两种形态
  const payload = body && typeof body === 'object' && 'data' in body && body.data ? body.data : body;
  if (body && body.ok === false) {
    return { ok: false, data: snap ? snap.data : null, stale: !!snap, at: snap ? snap.at : 0, error: 'bad_payload' };
  }

  const data = normalizeOverview(payload);
  writeSnapshot(instanceId, data);
  return { ok: true, data, stale: false, at: Date.now(), error: '' };
}
