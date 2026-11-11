// A small GitHub-flavoured Markdown renderer for previews (the pull request description).
// Escapes everything first, so the result is safe to put in innerHTML: only the tags made here
// come out, and links keep http(s) / mailto / relative targets only.
// Covers: headings, paragraphs, line breaks, **bold**, *italic*, ~~strike~~, `code`, fenced
// code, block quotes, lists (nested, ordered, - [ ] tasks), tables, rules, links, images, autolinks.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => {
  const t = u.trim().replace(/&amp;/g, '&');
  return /^(https?:|mailto:|#|\/|\.\.?\/)/i.test(t) || !/^[a-z][\w+.-]*:/i.test(t) ? esc(t) : '';
};

// inline: code spans first (their content stays literal), then links, emphasis, autolinks
function inline(src) {
  const keep = [];
  const hold = html => `\u0000${keep.push(html) - 1}\u0000`;
  let s = src.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, c) => hold(`<code>${esc(c.trim() ? c.replace(/^ (.*) $/, '$1') : c)}</code>`));
  s = esc(s);
  // ![alt](src) and [text](href "title")
  s = s.replace(/(!?)\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+&quot;[^)]*?&quot;)?\s*\)/g, (m, img, text, url) => {
    const u = safeUrl(url);
    if (!u) return m;
    return hold(img ? `<img src="${u}" alt="${text}">` : `<a href="${u}" target="_blank" rel="noopener">${text}</a>`);
  });
  // <https://...> and bare URLs
  s = s.replace(/&lt;((?:https?:\/\/|mailto:)[^\s&]+)&gt;/g, (_, u) => hold(`<a href="${u}" target="_blank" rel="noopener">${u}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]*[^\s<.,:;!?)'"\]])/g, (_, pre, u) => pre + hold(`<a href="${u}" target="_blank" rel="noopener">${u}</a>`));
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
    .replace(/(^|[^\w*])\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\w_])/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>')
    .replace(/ {2,}\n|\\\n/g, '<br>')
    .replace(/\n/g, '<br>'); // GitHub keeps single line breaks in comments and descriptions
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[+i]);
}

const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/;
const HEAD = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*)|$)/;
const cells = row => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
const isDelim = row => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(row);
const startsBlock = l => RULE.test(l) || FENCE.test(l) || HEAD.test(l) || QUOTE.test(l) || ITEM.test(l);

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = l.match(FENCE))) {
      const close = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}\\s*$`), body = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code${m[2] ? ` class="lang-${esc(m[2])}"` : ''}>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = l.match(HEAD))) { out.push(`<h${m[1].length}>${inline(m[2] || '')}</h${m[1].length}>`); i++; continue; }
    if (RULE.test(l)) { out.push('<hr>'); i++; continue; }
    if (QUOTE.test(l)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !startsBlock(lines[i]))) body.push(lines[i++].replace(QUOTE, ''));
      out.push(`<blockquote>${blocks(body)}</blockquote>`);
      continue;
    }
    if (ITEM.test(l)) { i = list(lines, i, out); continue; }
    if (l.includes('|') && i + 1 < lines.length && isDelim(lines[i + 1])) {
      const head = cells(l), align = cells(lines[i + 1]).map(c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : '');
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      let h = `<table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>`;
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) {
        const r = cells(lines[i]);
        h += `<tr>${head.map((_, k) => td('td', r[k] || '', k)).join('')}</tr>`;
      }
      out.push(h + '</tbody></table>');
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]); // a line no block took (should not happen)
    out.push(`<p>${inline(para.join('\n').trim())}</p>`);
  }
  return out.join('');
}

// A list from line i: items at the first item's indent; deeper lines belong to the item above.
function list(lines, i, out) {
  const first = lines[i].match(ITEM), ind = first[1].length, ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (m && m[1].length === ind && /\d/.test(m[2]) === ordered) {
      items.push([m[3] || '']);
      i++;
      continue;
    }
    const l = lines[i];
    if (!items.length) break;
    if (!l.trim()) {
      // a blank line ends the list unless the next line still belongs to it
      const n = lines[i + 1];
      if (n !== undefined && n.trim() && (n.match(/^ */)[0].length > ind || (n.match(ITEM) && n.match(ITEM)[1].length === ind))) { items[items.length - 1].push(''); i++; continue; }
      break;
    }
    const lead = l.match(/^ */)[0].length;
    if (lead > ind) { items[items.length - 1].push(l.slice(Math.min(lead, ind + 2 + (ordered ? 1 : 0)))); i++; continue; }
    if (startsBlock(l)) break;
    items[items.length - 1].push(l); i++; // lazy continuation of the paragraph
  }
  const tag = ordered ? 'ol' : 'ul';
  out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ''}>${items.map(it => {
    let text = it.join('\n'), task = '';
    const t = text.match(/^\[([ xX])\](?:\s+|$)/);
    if (t) { task = `<input type="checkbox" disabled${t[1] !== ' ' ? ' checked' : ''}> `; text = text.slice(t[0].length); }
    const body = blocks(text.split('\n'));
    // tight items: no <p> around a single paragraph
    const tight = body.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
    return `<li${task ? ' class="task"' : ''}>${task}${tight}</li>`;
  }).join('')}</${tag}>`);
  return i;
}

/** Markdown text to safe HTML. */
export function markdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  // <!-- comments --> (pull request templates use them as hints) are hidden, as on GitHub; not inside fenced code
  const parts = text.split(/(^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\2[`~]*[ \t]*(?=\n|$)|$))/m);
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 2) continue; // the fence marker group
    out += i % 3 === 1 ? parts[i] : parts[i].replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  }
  return blocks(out.split('\n'));
}
