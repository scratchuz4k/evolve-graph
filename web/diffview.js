// The diff view's table: syntax colours (keywords, strings, comments, functions, variables, and
// brackets coloured by nesting depth) and, on a removed line followed by its added version, the
// words that changed marked more strongly. No library: a small tokenizer per language family.
// Unit tested (tests/diffview.test.js).

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const words = s => new Set(s.split(/\s+/).filter(Boolean));

// ------------------------------------------------------------------ languages

const C_KW = words(`
  abstract as async await break case catch class const continue debugger declare default delete do else enum export extends
  final finally for foreach from function if implements import in instanceof interface let namespace new of private protected
  public readonly return static super switch this throw throws try typeof var void while with yield null undefined true false
  fn echo elseif endif endforeach endwhile isset empty unset require require_once include include_once self parent trait use
  match goto package func go defer chan fallthrough struct union unsigned signed sizeof typedef int long short char float
  double bool boolean byte string mut impl pub crate mod where loop dyn val fun override internal sealed when guard nil
  is sync volatile transient native assert`);
const PY_KW = words(`def class return if elif else for while in not and or is None True False import from as with try except
  finally raise lambda yield pass break continue global nonlocal assert del async await self cls match case`);
const SH_KW = words('if then else elif fi for while until do done case esac function in return export local echo exit set unset source alias select');
const RB_KW = words(`def end class module if elsif else unless while until for in do return yield begin rescue ensure raise
  require require_relative nil true false self and or not then case when lambda proc attr_accessor attr_reader private protected`);
const SQL_KW = words(`select from where insert into values update set delete create table alter drop index join left right inner
  outer cross on and or not null is as order by group having limit offset distinct union all primary key foreign references
  default exists in like between case when then else end begin commit rollback view trigger procedure function returns
  declare if asc desc unique constraint add column with recursive true false`);
const YAML_KW = words('true false null yes no on off');

const LANGS = {
  c: { kind: 'code', kw: C_KW, line: ['//'], blocks: [['/*', '*/', 'h-cm']], quotes: '\'"`', vars: false, types: true },
  php: { kind: 'code', kw: C_KW, line: ['//', '#'], blocks: [['/*', '*/', 'h-cm']], quotes: '\'"`', vars: true, types: true, ci: true },
  css: { kind: 'code', kw: new Set(), line: ['//'], blocks: [['/*', '*/', 'h-cm']], quotes: '\'"', css: true },
  py: { kind: 'code', kw: PY_KW, line: ['#'], blocks: [['"""', '"""', 'h-st'], ["'''", "'''", 'h-st']], quotes: '\'"', types: true },
  sh: { kind: 'code', kw: SH_KW, line: ['#'], blocks: [], quotes: '\'"`', vars: true },
  rb: { kind: 'code', kw: RB_KW, line: ['#'], blocks: [['=begin', '=end', 'h-cm']], quotes: '\'"`', types: true, vars: true },
  sql: { kind: 'code', kw: SQL_KW, line: ['--'], blocks: [['/*', '*/', 'h-cm']], quotes: '\'"`', ci: true },
  json: { kind: 'code', kw: words('true false null'), line: ['//'], blocks: [['/*', '*/', 'h-cm']], quotes: '"', keys: true },
  yaml: { kind: 'code', kw: YAML_KW, line: ['#'], blocks: [], quotes: '\'"', yaml: true, ci: true },
  ini: { kind: 'code', kw: words('true false'), line: ['#', ';'], blocks: [], quotes: '\'"', yaml: true },
  html: { kind: 'html' },
  md: { kind: 'md' },
  plain: { kind: 'plain' },
};
const EXT = {
  c: 'js mjs cjs jsx ts tsx mts cts java c h cc cpp cxx hpp hh cs go rs kt kts swift scala dart groovy gradle m mm proto zig v',
  php: 'php phtml',
  css: 'css scss sass less styl',
  py: 'py pyw pyi',
  sh: 'sh bash zsh fish ps1 psm1 bat cmd',
  rb: 'rb rake gemspec',
  sql: 'sql',
  json: 'json jsonc json5 webmanifest',
  yaml: 'yml yaml',
  ini: 'ini cfg conf toml properties env editorconfig gitattributes',
  html: 'html htm xml svg vue svelte xaml csproj props targets plist',
  md: 'md markdown mdx',
};
const BY_EXT = new Map();
for (const [lang, list] of Object.entries(EXT)) for (const e of list.split(' ')) BY_EXT.set(e, lang);
const BY_NAME = { dockerfile: 'sh', makefile: 'sh', gemfile: 'rb', rakefile: 'rb', '.gitignore': 'ini', '.env': 'ini', '.bashrc': 'sh', '.zshrc': 'sh' };

/** Language family of a file path ('c', 'php', 'py', 'html', …, 'plain'). */
export function langOf(path) {
  const base = String(path || '').split('/').pop().toLowerCase();
  if (base.endsWith('.blade.php')) return 'html';
  if (BY_NAME[base]) return BY_NAME[base];
  const dot = base.lastIndexOf('.');
  return (dot >= 0 && BY_EXT.get(base.slice(dot + 1))) || 'plain';
}

// ------------------------------------------------------------------ tokenizer

const BRACKETS = 3; // colours that cycle with depth
const bcls = d => 'h-b' + (((d % BRACKETS) + BRACKETS) % BRACKETS);
const ID = /[A-Za-z_À-￿][\wÀ-￿]*/y;
const CSS_ID = /-{0,2}[A-Za-z_][\w-]*/y;
const NUM =/(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*/y;
const VAR = /\$\{?[A-Za-z_][\w]*\}?|@[A-Za-z_][\w]*/y;
const OPS = ['?->', '->', '=>', '::', '===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '...'];
const at = (re, s, i) => { re.lastIndex = i; const m = re.exec(s); return m ? m[0] : null; };

/** A fresh state: open block comment / string, bracket depth, inside an HTML tag. */
export const freshState = () => ({ block: null, depth: 0, tag: false });

/**
 * One line as [{t: text, c: class}] (class '' = plain). `st` carries what continues on the next
 * line (block comments, bracket depth) and is updated.
 */
export function tokenize(line, lang, st) {
  const L = LANGS[lang] || LANGS.plain, out = [];
  if (line.length > 3000 || L.kind === 'plain') { out.push({ t: line, c: '' }); return out; }
  const push = (t, c = '') => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && last.c === c && (!c || c === 'h-cm' || c === 'h-st')) last.t += t; else out.push({ t, c });
  };
  if (L.kind === 'md') return mdLine(line, push, out);
  let i = 0;
  const n = line.length;
  if (st.block) {
    const e = line.indexOf(st.block.close);
    if (e < 0) { push(line, st.block.cls); return out; }
    push(line.slice(0, e + st.block.close.length), st.block.cls);
    i = e + st.block.close.length;
    st.block = null;
  }
  if (L.kind === 'html') return htmlLine(line, i, st, push, out);
  let prev = '', lineStart = true;
  while (i < n) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') { let j = i; while (j < n && (line[j] === ' ' || line[j] === '\t')) j++; push(line.slice(i, j)); i = j; continue; }
    const bl = L.blocks.find(b => line.startsWith(b[0], i));
    if (bl) {
      const e = line.indexOf(bl[1], i + bl[0].length);
      if (e < 0) { push(line.slice(i), bl[2]); st.block = { close: bl[1], cls: bl[2] }; return out; }
      push(line.slice(i, e + bl[1].length), bl[2]); i = e + bl[1].length; prev = ''; lineStart = false; continue;
    }
    // (CSS: "//" only after a space, never in url(http://…))
    if (L.line.some(m => line.startsWith(m, i) && (!L.css || !i || /\s/.test(line[i - 1])))) { push(line.slice(i), 'h-cm'); return out; }
    if (L.quotes.includes(ch)) {
      let j = i + 1;
      while (j < n && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, n);
      const key = (L.keys || L.yaml) && /^\s*:/.test(line.slice(j));
      push(line.slice(i, j), key ? 'h-pr' : 'h-st'); i = j; prev = 'str'; lineStart = false; continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') { push(ch, bcls(st.depth++)); i++; prev = ch; lineStart = false; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { push(ch, bcls(--st.depth)); i++; prev = ch; lineStart = false; continue; }
    let m = /\d/.test(ch) ? at(NUM, line, i) : null;
    if (m) { push(m, 'h-nu'); i += m.length; prev = 'num'; lineStart = false; continue; }
    if ((L.vars && ch === '$') || (ch === '@' && !L.css)) {
      m = at(VAR, line, i);
      if (m) { push(m, ch === '@' ? 'h-ty' : 'h-va'); i += m.length; prev = 'var'; lineStart = false; continue; }
    }
    if (L.css && (ch === '@' || ch === '#' || ch === '.')) {
      m = /[@#.][\w-]+/y; m.lastIndex = i; const r = m.exec(line);
      if (r && (ch === '@' || !/\d/.test(r[0][1] || ''))) { push(r[0], ch === '@' ? 'h-kw' : 'h-ty'); i += r[0].length; prev = 'id'; lineStart = false; continue; }
    }
    m = at(L.css ? CSS_ID : ID, line, i); // CSS: names-with-dashes, --custom-properties
    if (m) {
      const j = i + m.length;
      const id = line.slice(i, j), after = line.slice(j).trimStart();
      let c = '';
      if (L.yaml && lineStart && after.startsWith(':')) c = 'h-pr';
      else if (L.css && after.startsWith(':') && !after.startsWith('::')) c = 'h-pr';
      else if (L.kw.has(L.ci ? id.toLowerCase() : id)) c = 'h-kw';
      else if (prev === '->' || prev === '?->' || prev === '.' || prev === '::') c = after.startsWith('(') ? 'h-fn' : 'h-pr';
      else if (after.startsWith('(')) c = 'h-fn';
      else if (L.types && /^[A-Z][A-Z0-9_]*[a-z]/.test(id)) c = 'h-ty';
      push(id, c); i = j; prev = 'id'; lineStart = false; continue;
    }
    const op = OPS.find(o => line.startsWith(o, i));
    if (op) { push(op, 'h-op'); i += op.length; prev = op; lineStart = false; continue; }
    push(ch, ch === '.' || ch === ',' || ch === ';' ? '' : /[=+\-*/%<>!&|^~?:]/.test(ch) ? 'h-op' : '');
    prev = ch; i++; lineStart = ch === '-' && lineStart; // "- key:" in YAML lists
  }
  return out;
}

// HTML / XML / Vue: tags, attributes, attribute values, comments; brackets in text ({{ }})
function htmlLine(line, i, st, push, out) {
  const n = line.length;
  while (i < n) {
    if (line.startsWith('<!--', i)) {
      const e = line.indexOf('-->', i + 4);
      if (e < 0) { push(line.slice(i), 'h-cm'); st.block = { close: '-->', cls: 'h-cm' }; return out; }
      push(line.slice(i, e + 3), 'h-cm'); i = e + 3; continue;
    }
    const ch = line[i];
    if (!st.tag && ch === '<' && /[/A-Za-z!?]/.test(line[i + 1] || '')) {
      const m = at(/<[/!?]?[\w:.-]*/y, line, i);
      push(m, 'h-tg'); i += m.length; st.tag = true; continue;
    }
    if (st.tag) {
      if (line.startsWith('/>', i)) { push('/>', 'h-tg'); i += 2; st.tag = false; continue; }
      if (ch === '>') { push('>', 'h-tg'); i++; st.tag = false; continue; }
      if (ch === '"' || ch === "'") {
        const e = line.indexOf(ch, i + 1), j = e < 0 ? n : e + 1;
        push(line.slice(i, j), 'h-st'); i = j; continue;
      }
      const m = at(/[@:#]?[\w:.@-]+/y, line, i);
      if (m) { push(m, 'h-at'); i += m.length; continue; }
      push(ch); i++; continue;
    }
    if ('([{'.includes(ch)) { push(ch, bcls(st.depth++)); i++; continue; }
    if (')]}'.includes(ch)) { push(ch, bcls(--st.depth)); i++; continue; }
    let j = i + 1;
    while (j < n && !'<([{)]}'.includes(line[j])) j++;
    push(line.slice(i, j)); i = j;
  }
  return out;
}

// Markdown: headings, `code`, list markers, links
function mdLine(line, push, out) {
  if (/^\s{0,3}#{1,6}\s/.test(line)) { push(line, 'h-kw'); return out; }
  if (/^\s*(```|~~~)/.test(line)) { push(line, 'h-st'); return out; }
  const m = /^(\s*)([-*+]|\d+[.)])(\s+)/.exec(line);
  let i = 0;
  if (m) { push(m[1]); push(m[2], 'h-op'); push(m[3]); i = m[0].length; }
  const re = /`[^`]*`|\[[^\]]*\]\([^)]*\)/g;
  re.lastIndex = i;
  for (let r; (r = re.exec(line));) {
    push(line.slice(i, r.index));
    push(r[0], r[0][0] === '`' ? 'h-st' : 'h-fn');
    i = r.index + r[0].length;
  }
  push(line.slice(i));
  return out;
}

// ------------------------------------------------------------------ changed words

const WORD = /[A-Za-z0-9_À-￿]+|\s+|[^A-Za-z0-9_\sÀ-￿]/g;
const MAX_CELLS = 250000;

/**
 * The parts of a removed line `a` and its added version `b` that differ, as character ranges
 * {a: [[start, end]], b: [[start, end]]}; null when the lines are too different to be "the same
 * line, edited" (then only the whole-line colour shows).
 */
export function wordDiff(a, b) {
  if (a === b) return null;
  const A = a.match(WORD) || [], B = b.match(WORD) || [];
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  const a2 = A.slice(p, A.length - s), b2 = B.slice(p, B.length - s);
  const n = a2.length, m = b2.length;
  if ((n + 1) * (m + 1) > MAX_CELLS) return null;
  // longest common subsequence of the middle tokens
  const W = m + 1, T = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      T[i * W + j] = a2[i] === b2[j] ? T[(i + 1) * W + j + 1] + 1 : Math.max(T[(i + 1) * W + j], T[i * W + j + 1]);
    }
  }
  const keepA = new Array(n).fill(false), keepB = new Array(m).fill(false);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a2[i] === b2[j]) { keepA[i++] = true; keepB[j++] = true; } else if (T[(i + 1) * W + j] >= T[i * W + j + 1]) i++; else j++;
  }
  // how much stayed: too little and it is a different line, not an edit
  const solid = t => t.replace(/\s+/g, '').length;
  let same = 0;
  for (let i = 0; i < p; i++) same += solid(A[i]);
  for (let i = 0; i < s; i++) same += solid(A[A.length - 1 - i]);
  a2.forEach((t, i) => { if (keepA[i]) same += solid(t); });
  const la = solid(a), lb = solid(b);
  if (same < 0.25 * Math.max(la, lb)) return null;
  return { a: ranges(A, p, a2, keepA), b: ranges(B, p, b2, keepB) };
}
// changed tokens → [[start, end]] in characters, gaps of only whitespace closed
function ranges(all, p, mid, keep) {
  let pos = 0;
  for (let i = 0; i < p; i++) pos += all[i].length;
  const out = [];
  mid.forEach((t, i) => {
    if (!keep[i]) {
      const last = out[out.length - 1];
      if (last && last[1] === pos) last[1] += t.length; else out.push([pos, pos + t.length]);
    }
    pos += t.length;
  });
  // join ranges split by whitespace only ("foo bar" → one mark)
  const text = all.join(''), joined = [];
  for (const r of out) {
    const last = joined[joined.length - 1];
    if (last && /^\s*$/.test(text.slice(last[1], r[0]))) last[1] = r[1]; else joined.push(r);
  }
  return joined;
}

// ------------------------------------------------------------------ the table

// tokens with the changed ranges laid over them: one <span class="cw"> per range (one continuous
// mark), the coloured tokens inside it
function paint(toks, rs) {
  let html = '', pos = 0, ri = 0, open = false;
  for (const { t, c } of toks) {
    let k = 0;
    while (k < t.length) {
      const here = pos + k;
      while (rs && ri < rs.length && rs[ri][1] <= here) ri++;
      const r = rs && rs[ri];
      const inR = !!r && here >= r[0];
      const end = inR ? Math.min(t.length, r[1] - pos) : r ? Math.min(t.length, r[0] - pos) : t.length;
      if (inR !== open) { html += inR ? '<span class="cw">' : '</span>'; open = inR; }
      const piece = esc(t.slice(k, end));
      html += c ? `<span class="${c}">${piece}</span>` : piece;
      k = end;
    }
    pos += t.length;
  }
  return open ? html + '</span>' : html;
}

const META = /^(Binary files|new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to|copy from|copy to)/;

/** A unified diff (git's or a GitHub patch) as the diff view's table. `path` picks the colours. */
export function diffHtml(text, path) {
  if (!text || !text.trim()) return '<div class="empty">No textual changes</div>';
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length > 60000) lines.length = 60000;
  const rows = [];
  let o = 0, n = 0, inH = false;
  for (const l of lines) {
    if (l.startsWith('diff ')) { inH = false; continue; }
    if (l.startsWith('@@')) {
      inH = true;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
      if (m) { o = +m[1]; n = +m[2]; }
      rows.push({ k: 'hk', text: l });
      continue;
    }
    if (!inH) { if (META.test(l)) rows.push({ k: 'mt', text: l }); continue; }
    const ch = l[0], body = l.slice(1);
    if (ch === '+') rows.push({ k: 'ad', text: body, n: n++ });
    else if (ch === '-') rows.push({ k: 'dl', text: body, o: o++ });
    else if (ch === '\\') rows.push({ k: 'mt', text: l });
    else rows.push({ k: 'cx', text: body, o: o++, n: n++ });
  }
  // a run of removed lines then added ones: the i-th removed line pairs with the i-th added
  for (let i = 0; i < rows.length;) {
    if (rows[i].k !== 'dl') { i++; continue; }
    let j = i;
    while (j < rows.length && rows[j].k === 'dl') j++;
    let k = j;
    while (k < rows.length && rows[k].k === 'ad') k++;
    for (let t = 0; t < Math.min(j - i, k - j); t++) {
      const d = wordDiff(rows[i + t].text, rows[j + t].text);
      if (d) { rows[i + t].ch = d.a; rows[j + t].ch = d.b; }
    }
    i = Math.max(k, i + 1);
  }
  // colours: the old side (context + removed) and the new side (context + added) each keep their state
  const lang = langOf(path);
  let oldSt = freshState(), newSt = freshState();
  const out = [];
  for (const r of rows) {
    if (r.k === 'hk') {
      oldSt = freshState(); newSt = freshState();
      if (out.length) out.push('<tr class="gap"><td colspan="3"></td></tr>'); // room between hunks
      out.push(`<tr class="hk"><td class="ln"></td><td class="ln"></td><td>${esc(r.text)}</td></tr>`);
    } else if (r.k === 'mt') out.push(`<tr class="mt"><td class="ln"></td><td class="ln"></td><td>${esc(r.text)}</td></tr>`);
    else if (r.k === 'ad') out.push(`<tr class="ad"><td class="ln"></td><td class="ln">${r.n}</td><td><span class="sg">+</span>${paint(tokenize(r.text, lang, newSt), r.ch)}</td></tr>`);
    else if (r.k === 'dl') out.push(`<tr class="dl"><td class="ln">${r.o}</td><td class="ln"></td><td><span class="sg">-</span>${paint(tokenize(r.text, lang, oldSt), r.ch)}</td></tr>`);
    else {
      tokenize(r.text, lang, oldSt); // the old side moves on too
      out.push(`<tr><td class="ln">${r.o}</td><td class="ln">${r.n}</td><td><span class="sg"> </span>${paint(tokenize(r.text, lang, newSt))}</td></tr>`);
    }
  }
  return `<table class="dt">${out.join('')}</table>`;
}
