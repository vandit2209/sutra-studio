// A small Markdown renderer for reading the studio's own .md files (instructions, poet studies).
// Pure: text in, HTML string out; everything from the text is escaped. It covers what those files
// use: headings, paragraphs (line breaks kept), bold/italic/code, links, nested lists, numbered
// lines (any script's digits), tables, block quotes, code blocks and rules.

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Inline formatting of one escaped line. Code spans are cut out first so nothing inside them is formatted. */
export function inline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => (/^(https?:\/\/|#|\.{0,2}\/)/.test(url.replace(/&amp;/g, '&'))
      ? `<a href="${url}" target="_blank" rel="noopener">${label}</a>` : label))
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)(.+?)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*(?=[^\s*])(.+?)\*(?![*\w])/gu, '$1<em>$2</em>')
    .replace(/(^|[\s(])_(?=\S)(.+?)_(?=[\s).,;:!?।]|$)/gu, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

const LIST = /^(\s*)([-*+])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isTableRow = (line) => /\|/.test(line);

/**
 * Render Markdown text to an HTML string. `shift` lowers every heading by that many levels (a page
 * that already has its own h1 and h2 passes 1, so "#" becomes h2), never below h6.
 */
export function renderMarkdown(text, { shift = 0 } = {}) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (FENCE.test(line)) { // code block, shown as written
      const fence = FENCE.exec(line)[1];
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) { const n = Math.min(6, h[1].length + shift); out.push(`<h${n}>${inline(h[2])}</h${n}>`); i++; continue; }
    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }
    if (isTableRow(line) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && isTableRow(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead>`
        + `<tbody>${rows.map((r) => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(body.join('\n'), { shift })}</blockquote>`);
      continue;
    }
    if (LIST.test(line)) { // nested by indentation; a deeper item opens a list inside the previous item
      const stack = [];
      for (; i < lines.length; i++) {
        const m = LIST.exec(lines[i]);
        if (!m) {
          // an indented line without a marker continues the current item
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && stack.length) { out.push(`<br>${inline(lines[i].trim())}`); continue; }
          break;
        }
        const depth = m[1].replace(/\t/g, '    ').length;
        while (stack.length && depth < stack[stack.length - 1]) { out.push('</li></ul>'); stack.pop(); }
        if (!stack.length || depth > stack[stack.length - 1]) { out.push('<ul>'); stack.push(depth); } else out.push('</li>');
        out.push(`<li>${inline(m[3])}`);
      }
      while (stack.pop() !== undefined) out.push('</li></ul>');
      continue;
    }
    // a paragraph: consecutive plain lines, line breaks kept (the files write one rule per line)
    const para = [];
    for (; i < lines.length && lines[i].trim() && !HEADING.test(lines[i]) && !LIST.test(lines[i]) && !FENCE.test(lines[i])
      && !/^\s*>/.test(lines[i]) && !RULE.test(lines[i]) && !(isTableRow(lines[i]) && TABLE_SEP.test(lines[i + 1] || '')); i++) para.push(inline(lines[i].trim()));
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('\n');
}
