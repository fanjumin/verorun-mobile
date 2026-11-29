#!/usr/bin/env node
/* ============================================================
 * i18n 门禁（移动端）
 *
 * 与桌面仓 scripts/check-i18n.mjs 同口径，但只保留「移动端真的会犯」
 * 的六项检查——桌面那套包含 6200 个键的 CJK 基线，搬过来没有意义。
 *
 *   1. 键集对称：zh-CN 与 en-US 的键必须一一对应
 *   2. 占位符对称：同一个键的 {{name}} 集合必须一致（少一个就会丢变量）
 *   3. 英文无中日韩字符（复制粘贴中文最容易在这里漏）
 *   4. 引用完整：index.html 的 data-i18n* 与 app.js 的 t('key') 必须存在
 *   5. 冻结术语：研判 = research call，配对 = pairing（禁止 bind/link）
 *   6. 键预算：总量 ≤ 500（超过说明开始把句子拆成键了）
 *
 * 另附「未使用键」提示（不算失败）：删文案时容易忘删另一个语言包。
 *
 * 用法：node scripts/check-i18n.mjs [--verbose]
 * 退出码：0 通过，1 有错误
 * ============================================================ */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const I18N = path.join(REPO, 'src', 'i18n');
const LOCALES = ['zh-CN', 'en-US'];
const KEY_BUDGET = 500;
const VERBOSE = process.argv.includes('--verbose');

/** 除 app.js / index.html 外还要扫的分包目录（拆分后 t() / 键字面量会出现在子模块里） */
const JS_MODULE_DIRS = ['src/ui', 'src/core', 'src/voice', 'src/pages'];

function jsModulePaths() {
  const out = [];
  for (const rel of JS_MODULE_DIRS) {
    const dir = path.join(REPO, rel);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.js')) out.push(`${rel}/${name}`.replace(/\\/g, '/'));
    }
  }
  return out;
}

const errors = [];
const warns = [];

function fail(msg) { errors.push(msg); }
function warn(msg) { warns.push(msg); }

function readDict(locale) {
  const file = path.join(I18N, `${locale}.json`);
  if (!existsSync(file)) {
    fail(`缺少语言包：${path.relative(REPO, file)}`);
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === '_meta') continue;
      if (typeof v !== 'string') {
        fail(`${locale} · ${k} 不是字符串（语言包只放扁平的 key: string）`);
        continue;
      }
      out[k] = v;
    }
    return out;
  } catch (err) {
    fail(`${locale}.json 解析失败：${err.message}`);
    return {};
  }
}

const dicts = Object.fromEntries(LOCALES.map((l) => [l, readDict(l)]));

/* ---------- 1. 键集对称 ---------- */
const base = new Set(Object.keys(dicts['zh-CN']));
for (const locale of LOCALES.slice(1)) {
  const keys = new Set(Object.keys(dicts[locale]));
  for (const k of base) if (!keys.has(k)) fail(`${locale} 缺少键：${k}`);
  for (const k of keys) if (!base.has(k)) fail(`zh-CN 缺少键：${k}（${locale} 有）`);
}
const allKeys = new Set(Object.keys(dicts['zh-CN']));

/* ---------- 2. 占位符对称 ---------- */
const placeholders = (str) => {
  const set = new Set();
  for (const m of str.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) set.add(m[1]);
  // 旧式单花括号也算：迁移期两种都存在
  for (const m of str.matchAll(/(?<!\{)\{\s*(\w+)\s*\}(?!\})/g)) set.add(m[1]);
  return set;
};
for (const k of allKeys) {
  const zh = placeholders(dicts['zh-CN'][k] || '');
  for (const locale of LOCALES.slice(1)) {
    const other = placeholders(dicts[locale][k] || '');
    for (const name of zh) if (!other.has(name)) fail(`${k}：${locale} 缺少占位符 {{${name}}}`);
    for (const name of other) if (!zh.has(name)) fail(`${k}：${locale} 多出占位符 {{${name}}}（zh-CN 没有）`);
  }
}

/* ---------- 3. 英文无 CJK ---------- */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
for (const [k, v] of Object.entries(dicts['en-US'])) {
  if (CJK.test(v)) fail(`en-US · ${k} 含中文字符：${v}`);
}

/* ---------- 4. 引用完整 ---------- */
function collectFromHtml() {
  const file = path.join(REPO, 'src', 'index.html');
  const html = readFileSync(file, 'utf8');
  const keys = new Set();
  for (const attr of ['data-i18n', 'data-i18n-placeholder', 'data-i18n-title', 'data-i18n-aria-label']) {
    const re = new RegExp(`${attr}="([^"]+)"`, 'g');
    for (const m of html.matchAll(re)) keys.add(m[1]);
  }
  return keys;
}

function collectFromJs() {
  const keys = new Set();
  // 扫 app.js 与全部 ui/ 模块（拆分后 t() 也可能出现在子模块里，如 ui/sheet.js）
  const files = ['src/app.js'];
  const uiDir = path.join(REPO, 'src', 'ui');
  if (existsSync(uiDir)) {
    for (const name of readdirSync(uiDir)) {
      if (name.endsWith('.js')) files.push(path.join('src', 'ui', name));
    }
  }
  // t('key') / t("key") —— 模板字符串和三元表达式不在此列（动态拼的不强求静态可查）
  for (const rel of files) {
    const js = readFileSync(path.join(REPO, rel), 'utf8');
    for (const m of js.matchAll(/\bt\(\s*'([a-zA-Z0-9_.-]+)'/g)) keys.add(m[1]);
    for (const m of js.matchAll(/\bt\(\s*"([a-zA-Z0-9_.-]+)"/g)) keys.add(m[1]);
  }
  return keys;
}

const referenced = new Set([...collectFromHtml(), ...collectFromJs()]);
for (const k of referenced) {
  if (!allKeys.has(k)) fail(`引用了不存在的键：${k}`);
}

/* 间接引用：键名以对象字面量出现（如 CONN_LABEL = { [CONN.DIRECT]: 'conn.direct' }）
 * 这类写法没有 t('key') 形式，静态扫描容易漏。凡是源码里出现、且字典里确实存在的
 * 字符串字面量，一律算已引用——只用于「未使用键」提示，不豁免缺失键检查。 */
function collectLiterals() {
  const keys = new Set();
  for (const rel of ['src/app.js', 'src/index.html', ...jsModulePaths()]) {
    const text = readFileSync(path.join(REPO, rel), 'utf8');
    for (const m of text.matchAll(/['"]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)['"]/g)) {
      if (allKeys.has(m[1])) keys.add(m[1]);
    }
  }
  return keys;
}
for (const k of collectLiterals()) referenced.add(k);

/* 已知的动态族：键名前缀 + 运行时拼接，静态扫描扫不到，登记在此 */
const DYNAMIC_FAMILIES = ['band.', 'conn.route.', 'pair.reason.'];
const usedDynamic = [...referenced].filter((k) => DYNAMIC_FAMILIES.some((p) => k.startsWith(p)));

const unused = [...allKeys].filter((k) => {
  if (referenced.has(k)) return false;
  return !DYNAMIC_FAMILIES.some((p) => k.startsWith(p));
});
if (unused.length) warn(`未被引用的键 ${unused.length} 个：${unused.slice(0, 12).join(', ')}${unused.length > 12 ? ' …' : ''}`);

/* ---------- 5. 冻结术语 ---------- */
const TERMS = [
  { zh: '研判', forbid: /\b(analysis|report)\b/i, want: 'research call' },
  { zh: '配对', forbid: /\b(bind|bindings?|link|linked|linking)\b/i, want: 'pairing' },
  { zh: '中继', forbid: /\b(proxy|tunnel)\b/i, want: 'relay' },
  { zh: '产物', forbid: /\b(output|deliverable)s?\b/i, want: 'artifact' },
];
for (const k of allKeys) {
  const zh = dicts['zh-CN'][k] || '';
  const en = dicts['en-US'][k] || '';
  for (const term of TERMS) {
    if (!zh.includes(term.zh)) continue;
    // 短横线/单词边界之外还可能是 "pairings" 之类，用 \b 已覆盖
    if (term.forbid.test(en) && !new RegExp(term.want, 'i').test(en)) {
      fail(`${k}：中文含「${term.zh}」，英文应使用「${term.want}」，实际：${en}`);
    }
  }
  if (/[（(]\s*(yi|wan)\s*[)）]/i.test(en) || /\b(yi|wan)\b/i.test(en)) {
    fail(`${k}：英文里出现了拼音单位（yi/wan），请换算成 M/B：${en}`);
  }
  if (/\bCST\b/.test(en)) fail(`${k}：时区写 CST 有歧义，用 GMT+8：${en}`);
}

/* ---------- 6. 键预算 ---------- */
if (allKeys.size > KEY_BUDGET) {
  fail(`键总量 ${allKeys.size} 超过预算 ${KEY_BUDGET}；新增前先合并语义重复的键`);
}

/* ---------- 报告 ---------- */
const label = errors.length ? '✗' : '✓';
console.log(`${label} i18n 门禁：${allKeys.size} 个键 / ${LOCALES.length} 个语言包 / 引用 ${referenced.size} 处`
  + `（动态族 ${usedDynamic.length} 个）`);

if (VERBOSE) console.log('  语言包：', LOCALES.join(', '));

for (const w of warns) console.log(`  ! ${w}`);
for (const e of errors) console.log(`  ✗ ${e}`);

if (errors.length) {
  console.log(`\n失败：${errors.length} 项。修完再提交。`);
  process.exit(1);
}
console.log('  ✓ 键集对称、占位符对称、英文无中文、引用完整、术语一致、预算内');
