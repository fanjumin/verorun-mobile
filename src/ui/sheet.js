/* ============================================================
 * xlsx 网格渲染（上传文件预览用）
 *
 * 与产物 /api/deliverables/<id>/sheet 同一套网格结构（值 + 轻重样式 +
 * 合并单元格），外层横向滚动复用 markdown 表格样式。pptx 走
 * /files/preview/pdf 三态（与产物预览同一条 LibreOffice 管道）。
 *
 * 从 app.js「上传文件的 xlsx 网格渲染」区块抽出：唯一外部依赖是
 * i18n 的 t()，改为参数注入，避免与 app.js 形成循环导入。
 * ============================================================ */

/**
 * @param {object} grid 服务端 sheet 网格（sheets/merges/rows/truncated）
 * @param {(key: string, vars?: object) => string} t i18n 翻译函数
 * @returns {DocumentFragment}
 */
export function renderSheetGrid(grid, t) {
  const frag = document.createDocumentFragment();
  const sheets = (grid && grid.sheets) || [];
  const colIdx = (letters) => {
    let n = 0;
    for (const ch of String(letters)) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  sheets.forEach((sheet, si) => {
    if (sheets.length > 1) {
      const h = document.createElement('div');
      h.className = 'sheet-name';
      h.textContent = sheet.name || `Sheet ${si + 1}`;
      frag.appendChild(h);
    }
    const box = document.createElement('div');
    box.className = 'md-table';
    const table = document.createElement('table');
    const covered = new Set();
    const spans = new Map();
    (sheet.merges || []).forEach((m) => {
      const mm = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(String(m));
      if (!mm) return;
      const r1 = parseInt(mm[2], 10) - 1;
      const c1 = colIdx(mm[1]);
      const r2 = parseInt(mm[4], 10) - 1;
      const c2 = colIdx(mm[3]);
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          if (r !== r1 || c !== c1) covered.add(`${r}:${c}`);
        }
      }
      spans.set(`${r1}:${c1}`, { rowspan: r2 - r1 + 1, colspan: c2 - c1 + 1 });
    });
    (sheet.rows || []).forEach((row, ri) => {
      const tr = document.createElement('tr');
      (row || []).forEach((cell, ci) => {
        if (covered.has(`${ri}:${ci}`)) return;
        const td = document.createElement(cell && cell.b ? 'th' : 'td');
        if (cell && cell.v !== undefined && cell.v !== null) {
          td.textContent = String(cell.v);
          if (cell.t === 'n') td.classList.add('num');
        }
        const span = spans.get(`${ri}:${ci}`);
        if (span) {
          td.rowSpan = span.rowspan;
          td.colSpan = span.colspan;
        }
        tr.appendChild(td);
      });
      table.appendChild(tr);
    });
    box.appendChild(table);
    frag.appendChild(box);
  });
  if (grid && grid.truncated) {
    const note = document.createElement('div');
    note.className = 'preview-note';
    note.textContent = t('sheet.truncated');
    frag.appendChild(note);
  }
  return frag;
}
