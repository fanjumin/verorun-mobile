/* ============================================================
 * Markdown 渲染器（纯函数，无 DOM、无状态依赖）
 *
 * 从 app.js「渲染」区块抽出的部分：输入字符串、输出 HTML 字符串，
 * 不碰 thread/bubble DOM。方案 §5.2「复用现有渲染器，不引第三方」的
 * 落点。流式安全：未闭合的 ``` 代码块按代码块渲染，后续补文不重排。
 *
 * 导出：
 *   renderMarkdown(src)  块级 + 行内全量渲染
 *   escapeHtml(str)      供 app.js 内联转义复用
 * ============================================================ */

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 行内标记：`code` / **bold** / *em* / [text](http…) */
function renderInline(src) {
  const codes = [];
  let out = escapeHtml(src);
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return out;
}

/** 块级渲染：标题 / 列表 / 引用 / 分割线 / 段落。未闭合的代码块按代码块渲染（流式安全）。 */
export function renderMarkdown(src) {
  const segments = String(src).split('```');
  let html = '';
  segments.forEach((segment, index) => {
    if (index % 2 === 1) {
      const nl = segment.indexOf('\n');
      const body = nl >= 0 ? segment.slice(nl + 1) : segment;
      html += `<pre><code>${escapeHtml(body.replace(/\n$/, ''))}</code></pre>`;
    } else {
      html += renderBlocks(segment);
    }
  });
  return html;
}

/** 拆一行管道表：`| a | b |` → ['a','b']。`\|` 视为单元格内的字面竖线。 */
function splitPipeRow(line) {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '').replace(/\\\|/g, '\u0001');
  return s.split('|').map((c) => c.trim().replace(/\u0001/g, '|'));
}

function tableHtml(header, rows, aligns) {
  const attr = (a) => (a && a !== 'left' ? ` style="text-align:${a}"` : '');
  const th = header.map((c, k) => `<th${attr(aligns[k])}>${renderInline(c)}</th>`).join('');
  const tb = rows
    .map((r) => `<tr>${header.map((_, k) => `<td${attr(aligns[k])}>${renderInline(r[k] || '')}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="md-table"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`;
}

/**
 * GFM 管道表：首行表头 + 第二行对齐行 + 若干数据行。
 * 表头列数必须与对齐行一致，否则不认（避免把 `---` 分割线误判成单列表格）。
 * 流式渲染时表格可能只到表头，此时 tbody 为空但结构已正确，后续补行不会重排。
 */
function parseTable(lines, i) {
  if (!/^\s*\|/.test(lines[i])) return null;
  if (i + 1 >= lines.length) return null;
  const head = splitPipeRow(lines[i]);
  const sep = splitPipeRow(lines[i + 1]);
  if (!sep.length || sep.length !== head.length) return null;
  if (!sep.every((c) => /^:?-{2,}:?$/.test(c))) return null;

  const aligns = sep.map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
  });

  const rows = [];
  let j = i + 2;
  while (j < lines.length && /^\s*\|/.test(lines[j])) {
    rows.push(splitPipeRow(lines[j]));
    j += 1;
  }
  return { html: tableHtml(head, rows, aligns), next: j };
}

function renderBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let para = [];
  let list = null;

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    out.push(`<${list.type}>${list.items.map((i) => `<li>${renderInline(i)}</li>`).join('')}</${list.type}>`);
    list = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\s+$/, '');
    if (!line.trim()) { flushPara(); flushList(); continue; }

    const table = parseTable(lines, i);
    if (table) {
      flushPara(); flushList();
      out.push(table.html);
      i = table.next - 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara(); flushList();
      const level = Math.min(heading[1].length, 3);
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      if (!list || list.type !== 'ul') { flushList(); list = { type: 'ul', items: [] }; }
      list.items.push(bullet[1]);
      continue;
    }

    const ordered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushPara();
      if (!list || list.type !== 'ol') { flushList(); list = { type: 'ol', items: [] }; }
      list.items.push(ordered[2]);
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      flushPara(); flushList();
      out.push('<hr>');
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara(); flushList();
      out.push(`<blockquote>${renderInline(quote[1])}</blockquote>`);
      continue;
    }

    flushList();
    para.push(line);
  }

  flushPara();
  flushList();
  return out.join('');
}
