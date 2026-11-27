#!/usr/bin/env node
/* ============================================================
 * 本地预览服务器（零依赖，仅用于开发/验收）
 *
 * 它不替代核心仓，只做三件事：
 *   1. 把 src/ 当成 /m/ 目录发出去，样式与交互立刻可见；
 *   2. 从核心仓读 static/brand/<profile>/brand.json 与 i18n/*.yml，
 *      让 /m/brand 返回**真实**品牌配置 —— 预览到的就是换品牌后的样子；
 *   3. 用假的 SSE 回放一段回答，用来验收流式渲染、停止、错误条。
 *
 * 用法：
 *   node scripts/preview.mjs                 # http://127.0.0.1:8788/m/
 *   node scripts/preview.mjs --port 9000 --profile example
 *
 * 注意：这里不校验登录，所以不会出现登录门。真机上未登录会被 /m 的
 * authProbe 拦到 /admin/login。
 * ============================================================ */

import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SRC = path.join(REPO, 'src');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return fallback;
}

const PORT = Number(arg('port', process.env.PREVIEW_PORT || 8788));
/* 监听地址：默认只绑回环。真机验收时用 --host 0.0.0.0 暴露到局域网，
 * 否则手机永远连不上（内核 run_admin_win.py 同样是回环）。 */
const HOST = arg('host', process.env.PREVIEW_HOST || '127.0.0.1');
const PROFILE = arg('profile', process.env.BRAND_PROFILE || 'example');
const CORE = path.resolve(arg('core', process.env.VERORUN_CORE || path.join(REPO, '..', 'VeroRun')));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

/* ---------- 极简 i18n 读取：只认 `'key': 'value'` 这种扁平行 ---------- */
async function loadLocale(locale) {
  const file = path.join(CORE, 'i18n', `${locale}.yml`);
  try {
    const text = await readFile(file, 'utf8');
    const dict = {};
    for (const line of text.split('\n')) {
      const m = /^\s*'([^']+)'\s*:\s*'(.*)'\s*$/.exec(line)
        || /^\s*([\w.\-]+)\s*:\s*'?(.*?)'?\s*$/.exec(line);
      if (m) dict[m[1]] = m[2].replace(/''/g, "'");
    }
    return dict;
  } catch (_) {
    return {};
  }
}

async function buildBrand(locale) {
  const dir = path.join(CORE, 'static', 'brand', PROFILE);
  const raw = JSON.parse(await readFile(path.join(dir, 'brand.json'), 'utf8'));
  const dict = await loadLocale(locale || 'zh-CN');
  const t = (key, fallback) => (key && dict[key]) || fallback || '';
  const prefix = `/static/brand/${PROFILE}/`;
  const icons = {};
  for (const [size, name] of Object.entries(raw.icons || {})) {
    if (typeof name === 'string' && name.trim()) icons[String(size)] = prefix + name.trim();
  }
  return {
    id: raw.id || PROFILE,
    name: t(raw.name_key) || raw.id || PROFILE,
    short_name: t(raw.short_name_key) || t(raw.name_key) || raw.id || PROFILE,
    description: t(raw.description_key, ''),
    theme_color: raw.theme_color || '#334155',
    background_color: raw.background_color || '#f6f7f8',
    icon_url: icons['192'] || icons['512'] || '',
    icons,
  };
}

/* ---------- 假回答：故意覆盖标题/列表/行内代码/代码块 ---------- */
function mockReply(locale) {
  if (String(locale).startsWith('zh')) {
    return [
      '这是**预览模式**的示例回答，用来验证流式渲染与排版。',
      '',
      '### 验证清单',
      '- 标题、列表、行内 `code` 都能正确显示',
      '- 代码块横向滚动、不撑破气泡',
      '- 流式过程中光标跟随，停止按钮可中断',
      '',
      '```js',
      "fetch('/admin/agent-matrix/chat/stream', { method: 'POST' })",
      '```',
      '',
      '> 接入真实后端后，这里会换成模型的输出。',
    ].join('\n');
  }
  return [
    'This is a **preview-mode** sample answer, used to verify streaming and layout.',
    '',
    '### Checklist',
    '- Headings, lists and inline `code` render correctly',
    '- Code blocks scroll horizontally without breaking the bubble',
    '- The caret follows the stream and the stop button interrupts',
    '',
    '```js',
    "fetch('/admin/agent-matrix/chat/stream', { method: 'POST' })",
    '```',
    '',
    '> Once wired to the real backend, this becomes model output.',
  ].join('\n');
}



/* ---------- 产物（交付物）mock ----------
 * 真实接口在 agent_matrix/routes.py：列表 / 正文 / 预览(200|202|503) / 下载。
 * 这里造四种形态，正好覆盖前端的四条分支：md 渲染、优先 md、转 PDF、转不了。
 */
function tinyPdf(lines) {
  const content = 'BT /F1 16 Tf 36 170 Td (' + lines.join(') Tj 0 -24 Td (') + ') Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 220] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => { out += String(o).padStart(10, '0') + ' 00000 n \n'; });
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const ARTIFACT_MD = [
  '# 算力与半导体：今日复盘',
  '',
  '## 结论',
  '',
  '- 需求端：**订单能见度**延长到 Q2',
  '- 供给端：先进封装仍是瓶颈',
  '',
  '| 指标 | 今日 | 昨日 |',
  '| --- | --- | --- |',
  '| 板块涨幅 | +2.1% | -0.4% |',
  '| 成交额（亿） | 318 | 276 |',
].join('\n');

const ARTIFACTS = [
  { id: 'demo-md', title: '算力与半导体：今日复盘', formats: ['md'], available_formats: ['md'], created_at: '2026-11-22T20:41:00' },
  { id: 'demo-full', title: '估值表（md + 表格 + 幻灯）', formats: ['md', 'xlsx', 'pptx'], available_formats: ['md', 'xlsx', 'pptx'], created_at: '2026-11-22T19:12:00' },
  { id: 'demo-xlsx', title: '只读表格：三表联动', formats: ['xlsx'], available_formats: ['xlsx'], created_at: '2026-11-21T15:03:00' },
  { id: 'demo-pptx', title: '转不了的幻灯（演示 503）', formats: ['pptx'], available_formats: ['pptx'], created_at: '2026-11-20T09:30:00' },
];

/* ---------- /m/api/overview（BFF 聚合）mock ----------
 * 真实端点在核心仓（尚未发版）。这里按方案 §6 的契约造一份：
 * 首屏一个请求拿齐 指数 / 研判 / 自选 / 未读 / 任务。
 * --no-bff 时返回 404，用来验证「桌面端版本较旧」的降级分支。
 */
const NO_BFF = process.argv.includes('--no-bff');

const OVERVIEW = {
  as_of: '15:00',
  bff_version: 'preview',
  indices: [
    { code: '000001.SH', name: '上证指数', last: 3386.42, chg: 0.62 },
    { code: '399001.SZ', name: '深证成指', last: 10842.15, chg: 1.24 },
    { code: '399006.SZ', name: '创业板指', last: 2214.73, chg: -0.35 },
  ],
  research: {
    id: 'demo-research',
    title: '算力链：订单能见度延长到 Q2',
    headline: '今日 51 个信号里，算力与半导体方向分 68、置信 84%。驱动来自先进封装涨价与北美云厂 capex 上修；拥挤度已到 88 分位。',
    directionScore: 68,
    confidence: 84,
    derived: false,
    drivers: [
      { label: '先进封装涨价', value: '+2.4σ', tone: 'up' },
      { label: '北美 capex 上修', value: '+18%', tone: 'up' },
      { label: '拥挤度 88 分位', value: '偏高', tone: 'down' },
      { label: '北向净流入', value: '32.4 亿', tone: 'up' },
    ],
    job: { id: 'job-demo', state: 'done', progress: 100, title: '今日研判' },
  },
  watchlist: [
    { code: '688981', name: '中芯国际', last: 92.36, chg: 2.14, directionScore: 72, confidence: 84,
      metrics: { '市盈率': '68.2', '换手': '3.1%', '量比': '1.42', '总市值': '7350 亿' },
      drivers: [{ label: '先进封装产能' }, { label: '国产替代订单' }] },
    { code: '600519', name: '贵州茅台', last: 1523.0, chg: -0.48, directionScore: 12, confidence: 61,
      metrics: { '市盈率': '24.1', '换手': '0.32%', '量比': '0.88', '总市值': '1.91 万亿' } },
    { code: '300750', name: '宁德时代', last: 214.8, chg: 1.06, directionScore: 44, confidence: 70 },
    { code: '601899', name: '紫金矿业', last: 18.42, chg: 3.21, directionScore: 81, confidence: 88 },
    { code: '000858', name: '五粮液', last: 138.6, chg: -1.12, directionScore: -28, confidence: 66 },
    { code: '688111', name: '金山办公', last: 286.4, chg: -2.31, directionScore: -55, confidence: 74, derived: true },
  ],
  unread: { mail: 2, artifacts: 1 },
  counts: { signals: 51, symbols: 42 },
};

/* ---------- /m/api/analysis/jobs mock ----------
 * 三种状态各一条：跑完的、跑一半的、失败带原因的。
 * 失败那条故意保留后端原文（Missing credentials…），界面上要原样显示，
 * 不能改写成「失败」两个字——那是把排查成本推给用户。
 */
const JOBS = [
  {
    id: 'j-prev1', type: 'research', scope: 'research', symbol: '688981',
    state: 'done', progress: 100,
    created_at: '2026-11-27T09:12:00+08:00', finished_at: '2026-11-27T09:15:30+08:00',
    error_code: '', error: '',
  },
  {
    id: 'j-prev2', type: 'discuss', scope: 'discuss', symbol: '300750',
    state: 'running', progress: 50,
    created_at: '2026-11-27T10:02:00+08:00', finished_at: '',
    error_code: '', error: '',
  },
  {
    id: 'j-prev3', type: 'analyze', scope: 'full', symbol: '600519',
    state: 'failed', progress: 0,
    created_at: '2026-11-26T14:20:00+08:00', finished_at: '2026-11-26T14:20:41+08:00',
    error_code: 'NO_PROVIDER', error: 'Missing credentials: no LLM provider configured for stock_analysis',
  },
];

/* ---------- 预览用的内存文件表（仅 dev） ----------
 * 真实后端把文件落到 outputs/inbox/；预览服务器不碰磁盘，只放内存，
 * 用来验证「上传 → 气泡 → 点开预览」整条链路。
 */
const FILES = new Map();

function seedSamples() {
  FILES.set('inbox/示例-说明.md', {
    name: '示例-说明.md',
    body: Buffer.from([
      '# 预览示例',
      '',
      '这是**手机端预览**的 Markdown 渲染结果，含表格与代码块：',
      '',
      '| 项 | 值 |',
      '| --- | --- |',
      '| 格式 | md |',
      '| 渲染 | 本地 |',
      '',
      '```js',
      "openPreview('inbox/示例-说明.md', '示例-说明.md')",
      '```',
    ].join('\n'), 'utf8'),
  });
  FILES.set('inbox/示例-页面.html', {
    name: '示例-页面.html',
    body: Buffer.from('<!doctype html><meta name="viewport" content="width=device-width">'
      + '<body style="font-family:system-ui;padding:24px">'
      + '<h2>HTML 预览</h2><p>这段在 iframe 里渲染，且没有 allow-same-origin。</p>'
      + '<script>document.body.insertAdjacentHTML("beforeend","<p>脚本执行了：说明 sandbox 放行了 allow-scripts</p>")<\/script>',
      'utf8'),
  });
}

function parseMultipart(buf, contentType) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) return [];
  const boundary = Buffer.from('--' + m[1].trim());
  const parts = [];
  let idx = buf.indexOf(boundary);
  while (idx !== -1) {
    const start = idx + boundary.length + 2;
    const next = buf.indexOf(boundary, start);
    if (next === -1) break;
    const chunk = buf.subarray(start, next - 2);
    const sep = chunk.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const headers = chunk.subarray(0, sep).toString('utf8');
      const body = chunk.subarray(sep + 4);
      const fn = /filename="([^"]*)"/.exec(headers);
      const field = /name="([^"]*)"/.exec(headers);
      parts.push({ field: field ? field[1] : '', filename: fn ? fn[1] : '', body });
    }
    idx = next;
  }
  return parts;
}

seedSamples();

function sendJSON(res, data, status = 200, type = 'application/json; charset=utf-8') {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function sendFile(res, file) {
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (_) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

function readBodyBuffer(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function readBody(req) {
  return (await readBodyBuffer(req)).toString('utf8');
}

/* ---- 设备绑定 mock 状态（P0） ----
 * 预览服务器不验 Ed25519 签名：它只负责让配对流程在桌面上点得通。
 * 真验签在核心仓 shared/device_token.py。 */
const MOCK_INSTANCE_ID = 'preview-instance-0001';
const MOCK_BINDING_ID = 'preview-binding-0001';
const MOCK_DEVICE_TOKEN = 'dev_previewTokenPayload.mockSignature';
/* --require-bind：登录探针在缺少 Bearer 时返回 401，用来验配对页 */
const REQUIRE_BIND = process.argv.includes('--require-bind');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);

  if (p === '/m') { res.writeHead(302, { Location: '/m/' }); res.end(); return; }
  if (p === '/m/') return sendFile(res, path.join(SRC, 'index.html'));

  // ---- 设备绑定（P0）mock：任意 6 位码都通过，不验签 ----
  if (p === '/m/instance') {
    return sendJSON(res, {
      instance_id: MOCK_INSTANCE_ID, form: 'research',
      brand_id: PROFILE, version: '0.0.0-preview',
    });
  }
  if (p === '/m/pair/code' && req.method === 'POST') {
    return sendJSON(res, {
      success: true,
      data: { code: '123456', expires_in: 300, instance_id: MOCK_INSTANCE_ID,
              qr_text: `http://${req.headers.host}/m/#pair=123456` },
    });
  }
  if (p === '/m/pair/claim' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (_) { body = {}; }
    if (!/^\d{6}$/.test(String(body.code || ''))) {
      return sendJSON(res, { success: false, error: 'pair code invalid or expired' }, 400);
    }
    if (!body.pubkey) return sendJSON(res, { success: false, error: 'invalid device public key' }, 400);
    return sendJSON(res, {
      success: true,
      data: { device_token: MOCK_DEVICE_TOKEN, instance_id: MOCK_INSTANCE_ID,
              binding_id: MOCK_BINDING_ID, device_name: body.device_name || 'mobile' },
    });
  }
  if (p === '/m/auth/challenge' && req.method === 'POST') {
    await readBody(req);
    return sendJSON(res, {
      success: true,
      data: { nonce: `mock-nonce-${Date.now()}`, expires_in: 120, instance_id: MOCK_INSTANCE_ID },
    });
  }
  if (p === '/m/auth/verify' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (_) { body = {}; }
    if (!body.signature) return sendJSON(res, { success: false, error: 'signature verification failed' }, 401);
    return sendJSON(res, {
      success: true,
      data: { ok: true, instance_id: MOCK_INSTANCE_ID, binding_id: body.binding_id || MOCK_BINDING_ID,
              device_token: MOCK_DEVICE_TOKEN },
    });
  }
  if (p === '/m/bindings') {
    return sendJSON(res, {
      success: true,
      data: { instance_id: MOCK_INSTANCE_ID, items: [
        { binding_id: MOCK_BINDING_ID, device_name: 'preview phone',
          created_at: '2026-11-23T12:00:00', revoked: false, pubkey_hint: 'AAAA…' },
      ] },
    });
  }

  if (p === '/m/api/overview') {
    if (NO_BFF) return sendJSON(res, { success: false, error: 'not found' }, 404);
    return sendJSON(res, { success: true, data: OVERVIEW, meta: { source: 'preview' } });
  }

  if (p === '/m/brand') {
    try {
      return sendJSON(res, await buildBrand(url.searchParams.get('locale')));
    } catch (err) {
      return sendJSON(res, { error: `brand.json 读取失败: ${err.message}` }, 500);
    }
  }

  if (p === '/m/manifest.webmanifest') {
    try {
      const b = await buildBrand(url.searchParams.get('locale'));
      const icons = Object.entries(b.icons)
        .filter(([size]) => /^\d+$/.test(size))
        .map(([size, src]) => ({ src, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any' }));
      return sendJSON(res, {
        name: b.name, short_name: b.short_name, description: b.description,
        start_url: '/m/', scope: '/m/', display: 'standalone',
        background_color: b.background_color, theme_color: b.theme_color, icons,
      }, 200, 'application/manifest+json');
    } catch (err) {
      return sendJSON(res, { error: err.message }, 500);
    }
  }

  if (p.startsWith('/static/brand/')) {
    return sendFile(res, path.join(CORE, p.replace(/^\//, '')));
  }


  if (p === '/admin/agent-matrix/files/upload' && req.method === 'POST') {
    const raw = await readBodyBuffer(req);
    const parts = parseMultipart(raw, req.headers['content-type']);
    const file = parts.find((x) => x.filename);
    if (!file) return sendJSON(res, { success: false, error: 'no file' }, 400);
    const ext = (file.filename.split('.').pop() || '').toLowerCase();
    const rel = `inbox/${Date.now().toString(36)}-${file.filename}`;
    FILES.set(rel, { name: file.filename, body: file.body });
    const kind = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext) ? 'image'
      : ext === 'pdf' ? 'pdf'
      : ext === 'docx' ? 'docx'
      : ['txt', 'md', 'markdown', 'csv', 'json'].includes(ext) ? 'text' : 'binary';
    return sendJSON(res, { success: true, data: { rel_path: rel, name: file.filename, size: file.body.length, kind }, message: 'ok' });
  }

  if (p === '/admin/agent-matrix/files/raw') {
    const rel = url.searchParams.get('rel_path') || '';
    const hit = FILES.get(rel);
    if (!hit) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
    const ext = (hit.name.split('.').pop() || '').toLowerCase();
    const type = MIME[path.extname(hit.name)] || 'application/octet-stream';
    const headers = {
      'Content-Type': ext === 'md' ? 'text/plain; charset=utf-8' : type,
      'Content-Length': hit.body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (ext === 'html' || ext === 'svg') headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-popups allow-modals';
    if (url.searchParams.get('download')) headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(hit.name)}"`;
    res.writeHead(200, headers);
    res.end(hit.body);
    return;
  }

  // 登录探针：默认恒为已登录；--require-bind 时模拟「未绑定且无 cookie」
  if (p === '/admin/agent-matrix/chat/history') {
    if (REQUIRE_BIND && !String(req.headers.authorization || '').startsWith('Bearer ')) {
      return sendJSON(res, { success: false, error: 'Requires management permissions' }, 401);
    }
    return sendJSON(res, { success: true, data: [] });
  }

  if (p === '/admin/agent-matrix/agent/cancel') {
    await readBody(req);
    return sendJSON(res, { success: true, found: true });
  }

  if (p === '/admin/agent-matrix/chat/stream') {
    const raw = await readBody(req);
    let locale = 'zh-CN';
    try { locale = JSON.parse(raw).locale || locale; } catch (_) {}
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    const runId = Math.random().toString(16).slice(2);
    res.write(`data: ${JSON.stringify({ type: 'run_start', run_id: runId })}\n\n`);
    res.write('data: {"role":"assistant"}\n\n');

    const text = mockReply(url.searchParams.get('lang') || locale);
    let i = 0;
    let closed = false;
    req.on('close', () => { closed = true; });

    const timer = setInterval(() => {
      if (closed) { clearInterval(timer); return; }
      if (i >= text.length) {
        clearInterval(timer);
        res.write('data: [DONE]\n\n');
        res.end();
        // 模拟「这一轮桌面端生成了一个文件」：下一轮列表里会多一条，
        // 前端据此在气泡下面挂「本轮生成 1 个产物」
        const n = ARTIFACTS.filter((a) => a.id.startsWith('demo-new-')).length + 1;
        ARTIFACTS.unshift({
          id: `demo-new-${Date.now()}`,
          title: `本轮生成：临时报告 #${n}`,
          formats: ['md'],
          available_formats: ['md'],
          created_at: new Date().toISOString(),
        });
        return;
      }
      const step = 2 + Math.floor(Math.random() * 5);
      // 与真实后端一致：正文是 JSON **字符串**帧
      res.write(`data: ${JSON.stringify(text.slice(i, i + step))}\n\n`);
      i += step;
    }, 45);
    return;
  }



  if (p === '/m/api/documents') {
    return sendJSON(res, { ok: true, data: { items: ARTIFACTS }, error: null, meta: { ts: new Date().toISOString() } });
  }

  if (p === '/m/api/watchlist') {
    // 与内核 /m/api/watchlist 同形：{ok,data:{items}}
    return sendJSON(res, {
      ok: true,
      data: { items: OVERVIEW.watchlist, degraded: [] },
      error: null,
      meta: { ts: new Date().toISOString() },
    });
  }

  /* 研判任务：GET 列表 + POST 发起。
   * 与内核 /m/api/analysis/jobs 同形；--no-bff 一并 404，用来验证「桌面端版本较旧」分支。 */
  if (p === '/m/api/analysis/jobs') {
    if (NO_BFF) {
      return sendJSON(res, { ok: false, data: null, error: 'not found' }, 404);
    }
    if (req.method === 'POST') {
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (_) { body = {}; }
      const symbol = String(body.symbol || '').trim();
      const mode = String(body.mode || 'analyze').toLowerCase();
      if (!symbol) {
        return sendJSON(res, { ok: false, data: null, error: 'symbol is required' }, 400);
      }
      if (!['analyze', 'discuss', 'research'].includes(mode)) {
        return sendJSON(res, { ok: false, data: null, error: 'mode must be analyze|discuss|research' }, 400);
      }
      // 与后端同语义：同日同标的同 mode 已有成功任务就复用，已有在跑的就不重复入队。
      // 预览里不判重的话，连点两次会出现两条一模一样的「排队中」，
      // 看起来像客户端没做防抖（其实幂等在服务端）。
      const same = JOBS.find((j) => j.symbol === symbol
        && (j.scope || j.type) === mode
        && (j.state === 'queued' || j.state === 'running'));
      if (same) {
        return sendJSON(res, {
          ok: true,
          data: { mode, job_id: same.id, status: same.state, reuse: true },
          error: null,
          meta: { ts: new Date().toISOString() },
        });
      }
      const job = {
        id: `j-prev${JOBS.length + 1}`,
        type: mode,
        scope: mode,
        symbol,
        state: 'queued',
        progress: 0,
        created_at: new Date().toISOString(),
      };
      JOBS.unshift(job);
      return sendJSON(res, {
        ok: true,
        data: { mode, job_id: job.id, status: 'queued', reuse: false },
        error: null,
        meta: { ts: new Date().toISOString() },
      });
    }
    return sendJSON(res, {
      ok: true,
      data: { items: JOBS },
      error: null,
      meta: { ts: new Date().toISOString() },
    });
  }

  if (p === '/admin/agent-matrix/api/deliverables') {
    return sendJSON(res, { success: true, data: { items: ARTIFACTS }, message: 'ok' });
  }

  let am = /^\/admin\/agent-matrix\/api\/deliverables\/([^/]+)\/(text|preview\/([a-z]+)|download\/([a-z]+))$/.exec(p);
  if (am) {
    const id = am[1];
    const item = ARTIFACTS.find((x) => x.id === id);
    if (!item) return sendJSON(res, { success: false, error: 'not found' }, 404);
    if (am[2] === 'text') {
      if (!item.available_formats.includes('md')) return sendJSON(res, { success: false, error: 'no md' }, 404);
      return sendJSON(res, { success: true, data: { id, title: item.title, content: ARTIFACT_MD }, message: 'ok' });
    }
    if (am[3]) {
      const fmt = am[3];
      if (fmt === 'pptx') return sendJSON(res, { success: false, error: 'preview not available' }, 503);
      const pdf = tinyPdf([item.title, 'rendered by preview mock', 'format: ' + fmt]);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : pdf);
      return;
    }
    if (am[4]) {
      const body = Buffer.from(ARTIFACT_MD, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="${id}.md"`,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
  }

  // 语音资源：预览服务器从核心仓 admin/static/asr/ 直接下发，测的是真实引擎与模型
  if (p === '/m/asr/info') {
    const dir = path.join(CORE, 'admin', 'static', 'asr');
    const engine = path.join(dir, 'vosk.js');
    let model = '';
    try {
      model = (await readdir(dir)).find((f) => f.startsWith('vosk-model-') && f.endsWith('.tar.gz')) || '';
    } catch (_) {}
    const ready = existsSync(engine) && !!model;
    return sendJSON(res, {
      ready,
      engine: ready ? '/m/asr/vosk.js' : '',
      model: ready ? `/m/asr/${model}` : '',
      model_name: model,
      note: ready ? '' : '运行 tools/prepare_asr_assets.py 准备语音资源',
    });
  }

  if (p.startsWith('/m/asr/')) {
    return sendFile(res, path.join(CORE, 'admin', 'static', 'asr', path.basename(p)));
  }

  if (p.startsWith('/m/')) {
    const rel = p.slice(3);
    const file = path.resolve(SRC, rel);
    if (!file.startsWith(SRC)) { res.writeHead(403); res.end(); return; }
    return sendFile(res, file);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`预览已启动：http://${shown}:${PORT}/m/`);
  if (HOST === '0.0.0.0') {
    console.log('  已监听全部网卡（--host 0.0.0.0）：手机用本机局域网 IP + 此端口访问');
  }
  console.log(`  品牌配置：${PROFILE}（读自 ${path.join(CORE, 'static', 'brand', PROFILE, 'brand.json')}）`);
  if (!existsSync(path.join(CORE, 'static', 'brand', PROFILE, 'brand.json'))) {
    console.log('  ⚠ 没找到 brand.json，/m/brand 会返回 500');
  }
});
