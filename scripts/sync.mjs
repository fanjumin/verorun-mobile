#!/usr/bin/env node
/* ============================================================
 * 把本仓 src/ 同步进核心仓的 admin/static/mobile/。
 *
 * 为什么是「拷贝」而不是「核心仓引用本仓」：
 *   核心仓的 Flask 是 Flask(__name__, template_folder='templates')，默认就会把
 *   admin/static/ 挂在 /static/ 上；移动端页面走 admin/routes/mobile.py 的 /m
 *   蓝图，只认 admin/static/mobile/ 这一个目录。两个仓因此可以完全解耦：
 *   本仓管源码与构建，核心仓只管运行。
 *
 * 用法：
 *   node scripts/sync.mjs                     # 默认找同级目录 ../VeroRun
 *   node scripts/sync.mjs --target D:/x/...   # 指定核心仓根目录
 *   VERORUN_CORE=D:/Sites/VeroRun node scripts/sync.mjs
 *
 * 同步是「先清空再拷贝」：目标目录整体由本仓生成，残留旧文件只会造成
 * 线上跑着已删除代码的幻觉。为防止 --target 打错把别的目录清掉，
 * 目标路径必须以 admin/static/mobile 结尾，否则直接退出。
 * ============================================================ */

import { rm, mkdir, cp, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SRC = path.join(REPO, 'src');

const EXPECTED_SUFFIX = path.join('admin', 'static', 'mobile');

function parseArgs(argv) {
  const out = { target: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') out.target = argv[i + 1] || '';
    else if (arg.startsWith('--target=')) out.target = arg.slice('--target='.length);
  }
  return out;
}

function resolveTarget(argv) {
  const { target } = parseArgs(argv);
  if (target) {
    // 允许传核心仓根目录，也允许直接传 admin/static/mobile
    const abs = path.resolve(target);
    return abs.endsWith(EXPECTED_SUFFIX) ? abs : path.join(abs, EXPECTED_SUFFIX);
  }
  if (process.env.VERORUN_CORE) {
    return path.join(path.resolve(process.env.VERORUN_CORE), EXPECTED_SUFFIX);
  }
  return path.join(REPO, '..', 'VeroRun', EXPECTED_SUFFIX);
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full, base));
    else out.push({ rel: path.relative(base, full), size: (await stat(full)).size });
  }
  return out;
}

async function main() {
  const dest = path.resolve(resolveTarget(process.argv.slice(2)));

  if (!dest.endsWith(EXPECTED_SUFFIX)) {
    console.error(`✗ 目标路径不像核心仓的静态目录，已中止：${dest}`);
    process.exit(1);
  }
  if (!existsSync(SRC)) {
    console.error(`✗ 源目录不存在：${SRC}`);
    process.exit(1);
  }
  if (!existsSync(path.dirname(dest))) {
    console.error(`✗ 目标的上级目录不存在，先确认核心仓路径是否正确：${path.dirname(dest)}`);
    process.exit(1);
  }

  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  await cp(SRC, dest, { recursive: true });

  const files = await listFiles(dest);
  const total = files.reduce((sum, f) => sum + f.size, 0);

  console.log(`✓ 已同步 ${files.length} 个文件 → ${dest}`);
  for (const f of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
    console.log(`  ${String(f.size).padStart(7)}  ${f.rel.replace(/\\/g, '/')}`);
  }
  console.log(`  合计 ${(total / 1024).toFixed(1)} KB`);
  console.log('');
  console.log('提示：改动静态资源后需抬 src/sw.js 里的 CACHE 版本号，否则已装机的 PWA 仍读旧缓存。');
}

main().catch((err) => {
  console.error('✗ 同步失败：', err && err.message ? err.message : err);
  process.exit(1);
});
