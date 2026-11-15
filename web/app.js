import { layout } from './layout.js';
import { parseConflicts, choose, buildResult } from './conflict.js';
import { ciInit, ciWatch, ciDecorate, ciPanel } from './ci.js';
import { initJira, jiraRefresh, jiraSidebar, jiraCard, jiraPrefill, jiraOnlyPrefix, jiraAfterPush } from './jira.js';
import { initSentry, sentryRefresh } from './sentry.js';
import { initOpenIn } from './openin.js';
import { markdown } from './markdown.js';
import { diffHtml } from './diffview.js';

const ROW = 28, LANE = 16, PAD = 14, PAGE = 1500;
const DESKTOP = !!(window.gitGraph && window.gitGraph.desktop); // running inside the Electron shell
const API = 8; // must match API_VERSION in server.py
const OUTDATED = DESKTOP
  ? "This window's evolve-graph server is running older code than the page.\n\nRestart it: View → Restart Server (Ctrl+Shift+R)."
  : 'The evolve-graph server is running older code than this page.\n\nStop it (Ctrl+C) and start it again.';
const COLORS = ['#4ea1ff', '#f78c40', '#57c785', '#e05d9e', '#b388ff', '#e2b340', '#36c2c2', '#ff6b6b', '#9ccc65', '#7986cb', '#f06292', '#4dd0e1'];
const S = {
  commits: [], rows: [], idx: new Map(), refs: [], state: null, sel: null, hasMore: false,
  matches: [], mset: new Set(), mi: -1, dtok: 0, ftok: 0, fp: null, devfp: null, loading: false,
  // sidebar sections folded (remembered; at first only Local is open)
  closed: (() => { try { const v = localStorage.getItem('gg:sbClosed'); return new Set(v != null ? JSON.parse(v) : ['remote', 'tags', 'stashes']); } catch { return new Set(['remote', 'tags', 'stashes']); } })(),
  detail: null, sbPanel: null, sbq: '', selT: 0, offline: false,
  busy: null, // name of the running write action (one at a time)
  draft: { summary: '', desc: '', amend: false }, // commit message survives refreshes
  pullMode: (() => { try { return localStorage.getItem('gg:pullMode') || 'ff'; } catch { return 'ff'; } })(),
  autoFetch: 5, // minutes between automatic fetches
  autoFetchFailed: false, // paused after a failure until a manual Fetch works
  stashes: [],
  // detail drawer: open/closed, pinned beside the graph (else it floats over it), width, files as a tree
  drawer: false,
  pinned: (() => { try { return localStorage.getItem('gg:drawerPin') === '1'; } catch { return false; } })(),
  dw: (() => { try { return +localStorage.getItem('gg:drawerW') || 0; } catch { return 0; } })(),
  sw: (() => { try { return +localStorage.getItem('gg:sideW') || 0; } catch { return 0; } })(), // branch sidebar, 0 = default
  fileTree: (() => { try { return localStorage.getItem('gg:fileTree') === '1'; } catch { return false; } })(),
  shut: new Set(), // collapsed folders in the file tree ("area:dir/path")
};
const $ = q => document.querySelector(q);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const color = i => COLORS[((i % COLORS.length) + COLORS.length) % COLORS.length];
const xc = j => PAD + j * LANE;
const IC = {
  pc: '<svg class="ic" viewBox="0 0 16 16"><path d="M3 3.5h10v6.5H3zM1.5 11.5h13v1.5h-13z" fill="currentColor"/></svg>',
  cloud: '<svg class="ic" viewBox="0 0 16 16"><path d="M4.6 13h6.9a3 3 0 0 0 .3-6A4.4 4.4 0 0 0 3.4 8.3 2.4 2.4 0 0 0 4.6 13z" fill="currentColor"/></svg>',
  tag: '<svg class="ic" viewBox="0 0 16 16"><path d="M2 2.5h5.5l6.5 6.5-5 5L2.5 7.5z" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="5.3" cy="5.5" r="1.1" fill="currentColor"/></svg>',
  check: '<svg class="ic" viewBox="0 0 16 16"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  copy: '<svg class="ic" viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10.5 3.2A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.2 1.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  tree: '<svg class="ic" viewBox="0 0 16 16"><path d="M2 3h5M4 3v9.5h3.5M4 8h3.5M9.5 3H14M9.5 8H14M9.5 12.5H14" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  pin: '<svg class="ic" viewBox="0 0 16 16"><path d="M5.5 2h5M6.5 2v4L4 9h8L9.5 6V2M8 9v5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  x: '<svg class="ic" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  folder: '<svg class="ic" viewBox="0 0 16 16"><path d="M1.5 3.5h4.5l1.5 1.5h7v8h-13z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
};

// ------------------------------------------------------------------ helpers

async function api(p) {
  const r = await fetch(p, { cache: 'no-store' });
  let j;
  try { j = await r.json(); } catch { throw new Error(r.status + ' ' + r.statusText); }
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
// Write calls. The custom header is what lets the server tell us apart from other websites.
async function post(p, body) {
  const r = await fetch(p, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Git-Graph': '1' },
    body: JSON.stringify(body || {}),
  });
  if (r.status === 501) throw new Error(OUTDATED); // server predates the write API
  let j;
  try { j = await r.json(); } catch { throw new Error(r.status + ' ' + r.statusText); }
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
// One dialog for errors (Close) and confirmations (Cancel / OK). confirmModal resolves true/false.
let modalDone = null;
function openModal(title, text, ok, cancel, tone) {
  $('#mtitle').textContent = title;
  $('#mtitle').className = 'mtitle ' + (tone || 'err');
  $('#mout').textContent = text;
  $('#mout').hidden = !text;
  $('#minput').hidden = true;
  $('#mcheckw').hidden = true;
  $('#mclose').textContent = ok;
  $('#mclose').classList.toggle('primary', !!cancel);
  $('#mclose').classList.remove('danger');
  $('#mcancel').hidden = !cancel;
  $('#modal').hidden = false;
  $('#mclose').focus();
}
function showModal(title, text) {
  if (modalDone) closeModal(false);
  openModal(title, text, 'Close', false);
}
function confirmModal(title, text, ok, danger) {
  if (modalDone) closeModal(false);
  openModal(title, text, ok, true, 'ask');
  $('#mclose').classList.toggle('danger', !!danger);
  if (danger) $('#mcancel').focus(); // a stray Enter must not delete things
  return new Promise(res => { modalDone = res; });
}
/** Ask for a line of text (and optionally a checkbox). Resolves {value, checked} or null. */
async function promptModal(title, text, ok, { value = '', placeholder = '', check = null, checked = false } = {}) {
  if (modalDone) closeModal(false);
  openModal(title, text, ok, true, 'ask');
  const inp = $('#minput');
  inp.hidden = false;
  inp.value = value;
  inp.placeholder = placeholder;
  $('#mcheckw').hidden = !check;
  $('#mchecklabel').textContent = check || '';
  $('#mcheck').checked = checked;
  inp.focus();
  inp.select();
  const okd = await new Promise(res => { modalDone = res; });
  return okd ? { value: inp.value, checked: $('#mcheck').checked } : null;
}
function closeModal(result) {
  $('#modal').hidden = true;
  const done = modalDone;
  modalDone = null;
  if (done) done(!!result);
}
const lastLine = s => (s || '').trim().split('\n').filter(Boolean).pop() || '';
function toast(m) {
  const t = $('#toast');
  t.textContent = m; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => t.style.display = 'none', 3500);
}
function rel(t) {
  const s = Date.now() / 1000 - t;
  for (const [k, n] of [[31536000, 'y'], [2592000, 'mo'], [604800, 'w'], [86400, 'd'], [3600, 'h'], [60, 'm']]) if (s >= k) return Math.floor(s / k) + n + ' ago';
  return 'just now';
}
const absd = t => new Date(t * 1000).toLocaleString();
function avatar(n, e, lg) {
  const ini = (n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  let h = 0;
  for (const ch of (e || n || '')) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return `<span class="av${lg ? ' lg' : ''}" style="background:${color(Math.abs(h))}">${esc(ini)}</span>`;
}

// ------------------------------------------------------------------ graph + list

function setCommits(cs) {
  S.commits = cs;
  S.idx = new Map(cs.map((c, i) => [c.h, i]));
  const L = layout(cs);
  S.rows = L.rows;
  const gw = Math.min(PAD * 2 + (L.max - 1) * LANE, 420);
  document.documentElement.style.setProperty('--gw', gw + 'px');
  const H = (cs.length + (S.hasMore ? 1 : 0)) * ROW;
  $('#spacer').style.height = H + 'px';
  const g = $('#graph');
  g.setAttribute('width', gw); g.setAttribute('height', Math.max(H, 1));
  $('#count').textContent = `${cs.filter(c => !c.wip).length}${S.hasMore ? '+' : ''} commits`;
  if ($('#q').value) doSearch(true);
}

function refsHtml(refs, ci, max = 3) {
  if (!refs || !refs.length) return '';
  // a local branch and its remote(s) on the same commit share one pill
  const g = new Map();
  for (const r of refs) {
    if (r.type === 'branch' || r.type === 'remote') {
      const k = 'b:' + r.short;
      if (!g.has(k)) g.set(k, { short: r.short, local: false, cur: false, rem: [] });
      const o = g.get(k);
      if (r.type === 'branch') { o.local = true; o.cur = o.cur || !!r.current; } else o.rem.push(r.name);
    } else if (r.type === 'tag') g.set('t:' + r.name, { tag: r.name });
    else if (r.type === 'head') g.set('h', { head: true });
  }
  const items = [...g.values()].sort((a, b) => (b.cur || b.head ? 1 : 0) - (a.cur || a.head ? 1 : 0)), c = color(ci);
  const one = o => o.tag
    ? `<span class="ref tag" style="--c:${c}" title="tag ${esc(o.tag)}">${IC.tag}<span>${esc(o.tag)}</span></span>`
    : o.head
      ? `<span class="ref cur" style="--c:${c}" title="detached HEAD">HEAD</span>`
      : `<span class="ref${o.cur ? ' cur' : ''}" style="--c:${c}" title="${esc([o.local ? o.short : '', ...o.rem].filter(Boolean).join(', '))}">${o.cur ? IC.check : ''}<span>${esc(o.short)}</span>${o.local ? IC.pc : ''}${o.rem.length ? IC.cloud : ''}</span>`;
  let h = items.slice(0, max).map(one).join('');
  if (items.length > max) h += `<span class="ref plus" title="${esc(items.slice(max).map(o => o.tag || o.short || 'HEAD').join(', '))}">+${items.length - max}</span>`;
  return h;
}

function rowHtml(i) {
  const c = S.commits[i], r = S.rows[i];
  const cls = 'row cols' + (c.h === S.sel ? ' sel' : '') + (S.mset.has(i) ? ' hit' : '') + (c.wip ? ' wip' : '') + (c.h === S.flash ? ' flash' : '');
  if (c.wip) {
    const n = S.state.dirty, op = S.state.op ? `<span class="opflag">${S.state.op.toUpperCase()}</span> ` : '';
    return `<div class="${cls}" data-i="${i}" style="top:${i * ROW}px"><div></div><div class="msg">${op}<span class="subj">// WIP · ${n} changed file${n == 1 ? '' : 's'}</span></div><div></div><div></div><div></div></div>`;
  }
  return `<div class="${cls}" data-i="${i}" style="top:${i * ROW}px"><div></div>`
    + `<div class="msg" title="${esc(c.s)}">${refsHtml(c.refs, r.c)}<span class="subj">${esc(c.s)}</span></div>`
    + `<div class="au">${avatar(c.an, c.ae)}<span>${esc(c.an)}</span></div>`
    + `<div class="dtc" title="${absd(c.t)}">${rel(c.t)}</div><div class="sh">${c.h.slice(0, 7)}</div></div>`;
}
function segSvg(i, g) {
  const x1 = xc(g.a), x2 = xc(g.b), y1 = i * ROW + ROW / 2, y2 = y1 + ROW, m = (y1 + y2) / 2;
  const d = g.a === g.b ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${m} ${x2} ${m} ${x2} ${y2}`;
  return `<path d="${d}" stroke="${color(g.c)}"${g.d ? ' stroke-dasharray="3 3"' : ''}/>`;
}
function nodeSvg(i) {
  const c = S.commits[i], r = S.rows[i], x = xc(r.k), y = i * ROW + ROW / 2, col = color(r.c);
  if (c.wip) return `<circle cx="${x}" cy="${y}" r="6" fill="var(--bg)" stroke="${col}" stroke-width="2" stroke-dasharray="3 2"/>`;
  let s = '';
  if (S.state && c.h === S.state.head) s += `<circle cx="${x}" cy="${y}" r="9" fill="none" stroke="${col}" stroke-width="2"/>`;
  s += c.p.length > 1
    ? `<circle cx="${x}" cy="${y}" r="4" fill="${col}" stroke="var(--bg)" stroke-width="1.5"/>`
    : `<circle cx="${x}" cy="${y}" r="6" fill="${col}" stroke="var(--bg)" stroke-width="2"/>`;
  return s;
}

// Virtualized: only rows (and graph segments) in view are in the DOM.
let raf = 0;
function render() {
  const vp = $('#vp'), top = vp.scrollTop, h = vp.clientHeight, N = S.commits.length;
  $('#colhead').style.paddingRight = (vp.offsetWidth - vp.clientWidth) + 'px';
  const s = Math.max(0, Math.floor(top / ROW) - 8), e = Math.min(N - 1, Math.ceil((top + h) / ROW) + 8);
  let html = '';
  for (let i = s; i <= e; i++) html += rowHtml(i);
  if (S.hasMore) html += `<div class="row more" style="top:${N * ROW}px"><button class="btn" id="more">Load more commits</button></div>`;
  $('#rows').innerHTML = html;
  ciDecorate('rows');
  let p = '';
  for (let i = Math.max(0, s - 1); i <= e; i++) for (const g of S.rows[i].segs) p += segSvg(i, g);
  for (let i = s; i <= e; i++) p += nodeSvg(i);
  $('#graph').innerHTML = p;
  if (S.hasMore && e >= N - 3) loadMore();
}
const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); };

function ensure(i) {
  const vp = $('#vp'), y = i * ROW;
  if (y < vp.scrollTop) vp.scrollTop = y - ROW;
  else if (y + ROW > vp.scrollTop + vp.clientHeight) vp.scrollTop = y + 2 * ROW - vp.clientHeight;
}
function center(i) { const vp = $('#vp'); vp.scrollTop = i * ROW - vp.clientHeight / 2 + ROW / 2; }
// open = false keeps the drawer as it is (arrow keys, first load)
function select(i, how, open = true) {
  const c = S.commits[i];
  if (!c) return;
  if (S.sel !== c.h && isConflictOpen()) closeConflict(); // keep the editor while WIP stays selected
  S.sel = c.h;
  closeDiff();
  if (open) openDrawer();
  if (how === 'center') center(i); else if (how) ensure(i);
  render();
  clearTimeout(S.selT);
  S.selT = setTimeout(() => showDetail(c.h), 60);
}
async function jump(h) {
  let i = S.idx.get(h), n = 0;
  while (i == null && S.hasMore && n++ < 30) { await loadMore(true); i = S.idx.get(h); }
  if (i == null) return toast('Commit not in graph');
  select(i, 'center');
}

// ------------------------------------------------------------------ detail drawer

// The drawer slides in from the right over the graph, or sits beside it when pinned.
function applyDrawer() {
  document.body.classList.toggle('drawer', S.drawer);
  document.body.classList.toggle('pinned', S.pinned);
  schedule(); // pinned: the graph got narrower / wider
}
function openDrawer() { if (!S.drawer) { S.drawer = true; applyDrawer(); } }
function closeDrawer() {
  if (!S.drawer) return;
  S.drawer = false;
  closeDiff();
  applyDrawer();
  if (document.activeElement && $('#drawer').contains(document.activeElement)) document.activeElement.blur();
}
function setPinned(on) {
  S.pinned = on;
  try { on ? localStorage.setItem('gg:drawerPin', '1') : localStorage.removeItem('gg:drawerPin'); } catch { /* storage unavailable */ }
  applyDrawer();
  refreshDrawerHead();
}
function setFileTree(on) {
  S.fileTree = on;
  try { on ? localStorage.setItem('gg:fileTree', '1') : localStorage.removeItem('gg:fileTree'); } catch { /* storage unavailable */ }
  if (S.detail) return showDetail(S.detail.wip ? 'WIP' : S.detail.h);
  if (prOpen()) renderCompare(); // the pull request form's files
  refreshDrawerHead();
}
function setDrawerWidth(w, save) {
  S.dw = Math.round(Math.max(340, Math.min(w, innerWidth - 320, 1100)));
  document.body.style.setProperty('--dw', S.dw + 'px');
  if (save) try { localStorage.setItem('gg:drawerW', String(S.dw)); } catch { /* storage unavailable */ }
  schedule();
}
// Branch sidebar width (0 = default from the stylesheet)
function setSideWidth(w, save) {
  S.sw = w ? Math.round(Math.max(150, Math.min(w, innerWidth - 400, 700))) : 0;
  if (S.sw) document.body.style.setProperty('--swu', S.sw + 'px'); else document.body.style.removeProperty('--swu');
  if (save) try { S.sw ? localStorage.setItem('gg:sideW', String(S.sw)) : localStorage.removeItem('gg:sideW'); } catch { /* storage unavailable */ }
  schedule();
}
// top bar: what is shown, short hash + copy, file view, pin, close
const dbtn = (act, icon, title, on) => `<button class="ib${on ? ' on' : ''}" data-dact="${act}" title="${title}">${icon}</button>`;
const pinTitle = () => S.pinned ? 'Unpin: float over the graph' : 'Pin beside the graph';
const treeTitle = () => S.fileTree ? 'Show files as a list' : 'Show files as a folder tree';
// pin + close: the end of every drawer's top bar (commit, pull request, Jira ticket)
const drawerBtns = () => dbtn('pin', IC.pin, pinTitle(), S.pinned) + dbtn('close', IC.x, 'Close (Esc)');
function drawerHead(kind, h) {
  return `<div class="dhead"><span class="dkind">${kind}</span>`
    + (h ? `<code class="dsha" title="${h}">${h.slice(0, 7)}</code><button class="ib" data-copy="${h}" title="Copy full hash">${IC.copy}</button>` : '')
    + '<span class="sp"></span>'
    + dbtn('tree', IC.tree, treeTitle(), S.fileTree)
    + drawerBtns()
    + '</div>';
}
function refreshDrawerHead() {
  const h = $('#detail .dhead');
  if (!h) return;
  const pin = h.querySelector('[data-dact="pin"]'), tree = h.querySelector('[data-dact="tree"]');
  if (pin) { pin.classList.toggle('on', S.pinned); pin.title = pinTitle(); }
  if (tree) { tree.classList.toggle('on', S.fileTree); tree.title = treeTitle(); }
}
function setDetailEmpty(msg, err) {
  $('#detail').innerHTML = drawerHead('') + `<div class="empty${err ? ' err' : ''}">${esc(msg)}</div>`;
}

// area: 'unstaged' / 'staged' adds a stage / unstage button to the row (working tree only).
// depth: set in the tree view (indent, file name only).
function fileLi(f, i, area, depth) {
  const sl = f.path.lastIndexOf('/'), dir = sl >= 0 ? f.path.slice(0, sl + 1) : '', base = f.path.slice(sl + 1);
  const ns = f.bin ? '<span class="mut">bin</span>'
    : f.untracked ? '<span class="chip">new</span>'
      : f.st === 'U' ? '<span class="chip">conflict</span>'
        : `<span class="add">+${f.add ?? 0}</span><span class="del">−${f.del ?? 0}</span>`;
  const sides = S.detail && S.detail.sides;
  const pick = area === 'unstaged' && f.st === 'U' && sides
    ? ['ours', 'theirs'].map(s => `<button class="fa wide" data-side="${s}" data-ci="${i}" title="Resolve with ${esc(sides[s].name)}'s whole file">${esc(sides[s].short)}</button>`).join('') : '';
  const discard = area && f.st !== 'U' ? `<button class="fa" data-discard="${i}" title="Discard changes to this file">↺</button>` : '';
  const btn = pick + discard + (area === 'unstaged' ? `<button class="fa" data-stage="${i}" title="${f.st === 'U' ? 'Mark resolved (stage as it is now)' : 'Stage file'}">+</button>`
    : area === 'staged' ? `<button class="fa" data-unstage="${i}" title="Unstage file">−</button>` : '');
  const name = depth == null ? `<bdi><span class="dir">${esc(dir)}</span>${esc(base)}</bdi>` : `<bdi>${esc(base)}</bdi>`;
  return `<li data-f="${i}"${depth == null ? '' : ` style="--d:${depth}"`} title="${esc(f.old ? f.old + ' → ' + f.path : f.path)}"><span class="st st-${f.st}">${f.st}</span><span class="fp">${name}</span><span class="ns">${ns}</span>${btn}</li>`;
}
// entries: [{ f, i }] (i = index in S.detail.files). Flat list, or folders when the tree view is on.
// scope: keeps folder open/closed state apart per list (commit, unstaged, staged).
function fileList(entries, area, scope = 'c') {
  if (!S.fileTree) return `<ul class="files">${entries.map(e => fileLi(e.f, e.i, area)).join('')}</ul>`;
  const root = { dirs: new Map(), files: [] };
  for (const e of entries) {
    let n = root;
    for (const p of e.f.path.split('/').slice(0, -1)) {
      if (!n.dirs.has(p)) n.dirs.set(p, { dirs: new Map(), files: [] });
      n = n.dirs.get(p);
    }
    n.files.push(e);
  }
  const count = n => n.files.length + [...n.dirs.values()].reduce((s, c) => s + count(c), 0);
  const walk = (n, depth, prefix) => {
    let h = '';
    for (const [k, c0] of [...n.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      let name = k, c = c0;
      while (!c.files.length && c.dirs.size === 1) { const [[k2, c2]] = c.dirs; name += '/' + k2; c = c2; } // a/b/c in one row
      const path = prefix + name, key = scope + ':' + path, shut = S.shut.has(key);
      h += `<li class="tdir${shut ? ' shut' : ''}"><div class="trow" data-dir="${esc(key)}" style="--d:${depth}" title="${esc(path)}">`
        + `<span class="tw">▾</span>${IC.folder}<span class="dn">${esc(name)}</span><span class="mut tc">${count(c)}</span></div>`
        + `<ul>${walk(c, depth + 1, path + '/')}</ul></li>`;
    }
    const base = e => e.f.path.slice(e.f.path.lastIndexOf('/') + 1);
    for (const e of n.files.sort((a, b) => base(a).localeCompare(base(b)))) h += fileLi(e.f, e.i, area, depth);
    return h;
  };
  return `<ul class="files tree">${walk(root, 0, '')}</ul>`;
}
function statBar(A, D) {
  return A + D ? `<span class="sbar" title="+${A} −${D}"><i class="a" style="flex:${A}"></i><i class="d" style="flex:${D}"></i></span>` : '';
}
function filesBlock(files, note) {
  const A = files.reduce((s, f) => s + (f.add || 0), 0), D = files.reduce((s, f) => s + (f.del || 0), 0);
  return `<div class="fhead"><span>${files.length} file${files.length == 1 ? '' : 's'} changed</span><span class="fstat"><span class="add">+${A}</span><span class="del">−${D}</span>${statBar(A, D)}</span></div>`
    + (note ? `<div class="note">${note}</div>` : '')
    + fileList(files.map((f, i) => ({ f, i })), '');
}
function commitHtml(d) {
  const nl = d.body.indexOf('\n'), subj = nl < 0 ? d.body : d.body.slice(0, nl), body = nl < 0 ? '' : d.body.slice(nl + 1).trim();
  const r = S.rows[S.idx.get(d.h)], ci = r ? r.c : 0;
  const stash = S.stashes.some(s => s.h === d.h), merge = d.p.length > 1;
  const when = t => `<span title="${absd(t)}">${rel(t)}</span>`;
  // committer only when it says something new: another person (GitHub for PR merges) or a later time (rebase, amend)
  const otherPerson = d.cn !== d.an || d.ce !== d.ae;
  const committer = otherPerson || Math.abs(d.ct - d.at) > 60
    ? `<div class="mrow mut">${otherPerson ? `${avatar(d.cn, d.ce)}<span>committed by <b class="fg">${esc(d.cn)}</b></span>` : '<span>committed</span>'}<span class="sp"></span>${when(d.ct)}</div>` : '';
  const parent = (p, k) => {
    const i = S.idx.get(p), c = i != null ? S.commits[i] : null;
    const lbl = !merge ? 'parent' : k ? 'merged' : 'into';
    const tip = !merge ? 'Parent commit' : k ? 'Merged-in commit (the branch that was merged)' : 'First parent (the branch merged into)';
    return `<a href="#" class="prow" data-h="${p}" title="${tip}: ${p}"><span class="plbl mut">${lbl}</span><code>${p.slice(0, 7)}</code><span class="ps">${c ? esc(c.s) : ''}</span></a>`;
  };
  return drawerHead(stash ? 'Stash' : merge ? 'Merge commit' : 'Commit', d.h)
    + `<div class="dsec dtop"><div class="dsubj">${esc(subj)}</div>`
    + (d.refs && d.refs.length ? `<div class="drefs">${refsHtml(d.refs, ci, 20)}</div>` : '')
    + (body ? `<pre class="dbody">${esc(body)}</pre>` : '') + '</div>'
    + `<div class="dsec dmeta"><div class="who">${avatar(d.an, d.ae, 1)}<div class="wn"><div><b>${esc(d.an)}</b></div><div class="mut" title="${esc(d.ae)}">${esc(d.ae)}</div></div>`
    + `<div class="wt"><div>${rel(d.at)}</div><div class="mut">${absd(d.at)}</div></div></div>`
    + committer
    + `<div class="plist">${d.p.map(parent).join('') || '<div class="mut">Root commit (no parent)</div>'}</div></div>`
    + filesBlock(d.files, stash ? 'Changes to tracked files (untracked files the stash saved are not listed)'
      : merge ? 'Changes shown against the first parent' : '');
}
// Working tree: unstaged + staged lists (like `git status`) and the commit box.
function wipHtml(d) {
  const ro = d.readOnly;
  const sec = (title, files, area, allLabel) =>
    `<div class="fhead"><span>${title} <span class="mut">${files.length}</span></span>`
    + (!ro && files.length ? `<button class="btn sm" data-all="${area}">${allLabel}</button>` : '') + '</div>'
    + (files.length ? fileList(files.map(f => ({ f, i: d.files.indexOf(f) })), ro ? '' : area, area)
      : `<div class="note">${area === 'staged' ? 'Nothing staged yet' : 'No unstaged changes'}</div>`);
  const tools = ro || d.op || d.conflicts.length ? '' : '<div class="wtools"><button class="btn sm" data-wip="stash" title="Save all changes in a stash and clean the working tree">Stash</button>'
    + '<button class="btn sm dangerous" data-wip="discard" title="Throw away all uncommitted changes">Discard all…</button></div>';
  return drawerHead('Working tree') + `<div class="dsec"><div class="whead"><div><div class="dsubj">Uncommitted changes</div><div class="mut">on ${esc(d.branch || 'detached HEAD')}${d.head ? ' · HEAD ' + d.head.slice(0, 7) : ''}</div></div>${tools}</div></div>`
    + jiraCard() // the branch's Jira issue, if any
    + opBar(d)
    + sec('Unstaged', d.unstaged, 'unstaged', 'Stage all')
    + sec('Staged', d.staged, 'staged', 'Unstage all')
    + (ro || d.op === 'rebase' ? '' : commitBox(d)); // a rebase finishes with Continue, not Commit
}
// Merge / rebase / cherry-pick in progress: what's happening, conflicts left, how to finish.
function opBar(d) {
  if (!d.op && d.conflicts.length) { // e.g. a stash that didn't apply cleanly
    const n = d.conflicts.length;
    return `<div class="opbar"><div class="optitle">Conflicts in the working tree</div><div><span class="del">${n} file${n == 1 ? '' : 's'} with conflicts</span></div>`
      + `<div class="mut">Click a conflicted file to resolve it here, or keep one side with ${esc(d.sides.ours.short)} / ${esc(d.sides.theirs.short)}.</div></div>`;
  }
  if (!d.op) return '';
  const n = d.conflicts.length;
  const finish = d.op === 'rebase' ? 'then Continue rebase' : 'then Commit to finish';
  return `<div class="opbar"><div class="optitle">${esc(d.opTitle || d.op)}</div>`
    + `<div>${n ? `<span class="del">${n} file${n == 1 ? '' : 's'} with conflicts</span>` : '<span class="add">No conflicts left</span>'}</div>`
    + `<div class="mut">${n ? `Click a conflicted file to resolve it here (or keep one side with ${esc(d.sides.ours.short)} / ${esc(d.sides.theirs.short)}), ${finish}.` : `Stage any remaining changes, ${finish}.`}</div>`
    + (d.readOnly ? '' : `<div class="opbtns">${d.op === 'rebase' ? `<button class="btn sm primary" data-op="continue"${n ? ' disabled' : ''}>Continue rebase</button>` : ''}`
      + `<button class="btn sm" data-op="abort">Abort ${d.op}</button></div>`)
    + '</div>';
}
function commitBox(d) {
  const dr = S.draft;
  return `<div class="cbox">`
    + `<div class="crow"><input id="csum" placeholder="Summary (required)" value="${esc(dr.summary)}" autocomplete="off" spellcheck="true"><span id="ccount" class="mut"></span></div>`
    + `<textarea id="cdesc" placeholder="Description" rows="4" spellcheck="true">${esc(dr.desc)}</textarea>`
    + `<div class="chks"><label class="chk"><input type="checkbox" id="camend"${dr.amend && !d.op ? ' checked' : ''}${d.head && !d.op ? '' : ' disabled'}> Amend previous commit</label>`
    + `<label class="chk" title="git commit --no-verify: don't run pre-commit / commit-msg hooks. Remembered for this repository."><input type="checkbox" id="cskip"${skipHooks() ? ' checked' : ''}> Skip hooks</label></div>`
    + `<button class="btn primary" id="cgo"></button>`
    + `<div class="hint mut">Ctrl+Enter to commit</div></div>`;
}
// "Skip hooks" is remembered per repository (some repos' hooks only work in a container)
const skipKey = () => 'gg:skipHooks:' + (S.state ? S.state.path : '');
function skipHooks() { try { return localStorage.getItem(skipKey()) === '1'; } catch { return false; } }
function setSkipHooks(on) {
  try { on ? localStorage.setItem(skipKey(), '1') : localStorage.removeItem(skipKey()); } catch { /* storage unavailable */ }
  updateCommitBox();
}
function updateCommitBox() {
  const d = S.detail, go = $('#cgo');
  if (!go || !d || !d.wip) return;
  const n = d.staged.length, dr = S.draft, len = dr.summary.length;
  const finishing = d.op === 'merge' || d.op === 'cherry-pick', blocked = d.conflicts && d.conflicts.length;
  const hooks = skipHooks() ? ' · no hooks' : '';
  if (finishing) {
    // finishing a merge may need no staged changes at all (e.g. conflicts resolved as "ours")
    go.textContent = blocked ? 'Resolve conflicts to commit' : `Commit ${d.op}${hooks}`;
    go.disabled = !!S.busy || !!blocked || !dr.summary.trim() || jiraOnlyPrefix(dr);
  } else {
    go.textContent = (dr.amend ? (n ? `Amend last commit with ${n} file${n == 1 ? '' : 's'}` : 'Amend last commit message')
      : n ? `Commit ${n} file${n == 1 ? '' : 's'}` : 'Stage files to commit') + (n || dr.amend ? hooks : '');
    go.disabled = !!S.busy || !dr.summary.trim() || jiraOnlyPrefix(dr) || (!dr.amend && !n);
  }
  const c = $('#ccount');
  c.textContent = len ? len : '';
  c.classList.toggle('warn', len > 72); // git convention: keep the summary short
}
async function showDetail(h) {
  const t = ++S.dtok, box = $('#detail');
  const same = S.detail && (S.detail.h || 'WIP') === h;
  if (!same) setDetailEmpty('Loading…');
  let d;
  try { d = await api('/api/commit?h=' + encodeURIComponent(h)); }
  catch (e) { if (t === S.dtok) setDetailEmpty(e.message, true); return; }
  if (t !== S.dtok) return;
  if (d.wip) d.files = [...d.unstaged, ...d.staged]; // one index space for data-f / openDiff
  if (d.wip && d.opMessage && S.draftFrom !== d.opMessage) {
    // start the merge commit from git's prepared message ("Merge branch 'x' into y"), once
    S.draftFrom = d.opMessage;
    if (!S.draft.summary.trim() && !S.draft.desc.trim()) {
      const nl = d.opMessage.indexOf('\n');
      S.draft = { summary: nl < 0 ? d.opMessage : d.opMessage.slice(0, nl), desc: nl < 0 ? '' : d.opMessage.slice(nl + 1).trim(), amend: false };
    }
  }
  if (d.wip && d.op) S.draft.amend = false;
  jiraPrefill(d); // "CPQ-571: " on the issue's branch
  S.detail = d;
  // re-rendering must not steal the cursor from the commit message being typed
  const a = document.activeElement, keep = a && (a.id === 'csum' || a.id === 'cdesc') ? [a.id, a.selectionStart, a.selectionEnd] : null;
  const scroll = same ? box.scrollTop : 0;
  box.innerHTML = d.wip ? wipHtml(d) : commitHtml(d);
  ciDecorate('detail');
  box.scrollTop = scroll;
  if (keep) { const el = $('#' + keep[0]); el.focus(); el.setSelectionRange(keep[1], keep[2]); }
  updateCommitBox();
}

// ------------------------------------------------------------------ write actions

async function runAction(name, label, fn) {
  if (S.busy) return;
  S.busy = name;
  renderActions();
  const opBefore = S.state && S.state.op;
  try {
    const r = await fn();
    if (r && r.output !== undefined) toast(`${label}: ${lastLine(r.output) || 'done'}`);
  } catch (e) {
    showModal(`${label} failed`, e.message);
  } finally {
    S.busy = null;
    renderActions();
    await load();
    // a merge/rebase just stopped (e.g. on conflicts, also from Pull): open the working tree
    if (S.state && S.state.op && S.state.op !== opBefore && S.idx.has('WIP')) select(S.idx.get('WIP'), 'center');
    // after a commit that cleaned the tree, show the new commit
    if (S.afterCommit) {
      const i = S.idx.get(S.afterCommit);
      S.afterCommit = null;
      if (!S.sel && i != null) select(i, 'center');
    }
  }
}
const doFetch = () => runAction('fetch', 'Fetch', async () => {
  const r = await post('/api/fetch');
  S.autoFetchFailed = false; // a manual fetch that works resumes auto-fetch
  return r;
});

// Auto-fetch: keeps the ↓ badges and the merge "behind" check current. Runs when the last fetch
// (FETCH_HEAD's time, from the server) is older than the interval; quietly pauses after a failure.
async function autoFetchTick() {
  const st = S.state;
  if (!S.autoFetch || !st || st.readOnly || S.busy || S.loading || S.autoFetchFailed || document.hidden) return;
  if (Date.now() / 1000 - (st.lastFetch || 0) < S.autoFetch * 60) return;
  if (st.remotes && !st.remotes.length) return; // nothing to fetch from
  S.busy = 'fetch';
  renderActions();
  try { await post('/api/fetch'); }
  catch (e) {
    S.autoFetchFailed = true;
    toast(`Auto-fetch paused: ${lastLine(e.message).slice(0, 140)} (click Fetch to retry)`);
  } finally {
    S.busy = null;
    renderActions();
    await load();
  }
}
const doPull = () => runAction('pull', 'Pull', () => post('/api/pull', { mode: S.pullMode }));
const doPush = async () => {
  const branch = S.state && S.state.branch;
  let pushed = false;
  await runAction('push', 'Push', async () => {
    let r = await post('/api/push');
    if (r.needsUpstream) {
      if (!await confirmModal(`Publish ${r.branch}?`, `Branch "${r.branch}" has no upstream yet.\n\nPush it to ${r.remote} and track ${r.remote}/${r.branch}?`, 'Push')) return null;
      r = await post('/api/push', { setUpstream: true });
    }
    pushed = true;
    jiraAfterPush(branch); // Integrations → Jira → After Push (off by default); says what it did
    return r;
  });
  if (pushed) offerPr();
};
function doCommit() {
  const dr = S.draft, d = S.detail;
  const finishing = d && (d.op === 'merge' || d.op === 'cherry-pick');
  if (!d || !d.wip || !dr.summary.trim() || jiraOnlyPrefix(dr) || (!dr.amend && !d.staged.length && !finishing)) return;
  if (finishing && d.conflicts.length) return;
  const message = dr.summary.trim() + (dr.desc.trim() ? '\n\n' + dr.desc.trim() : '');
  return runAction('commit', dr.amend ? 'Amend' : 'Commit', async () => {
    const r = await post('/api/commit', { message, amend: dr.amend, noVerify: skipHooks() });
    S.draft = { summary: '', desc: '', amend: false };
    S.afterCommit = r.head;
    return r;
  });
}
// stage/unstage: quick, so no toast; errors still get the dialog
const doStage = (body, un) => runAction('stage', un ? 'Unstage' : 'Stage', async () => {
  await post(un ? '/api/unstage' : '/api/stage', body);
});
function setAmend(on) {
  const dr = S.draft, last = (S.detail && S.detail.lastMessage) || '';
  const nl = last.indexOf('\n'), sum = nl < 0 ? last : last.slice(0, nl), desc = nl < 0 ? '' : last.slice(nl + 1).trim();
  const blank = (!dr.summary.trim() || jiraOnlyPrefix(dr)) && !dr.desc.trim();
  if (on && blank) { dr.summary = sum; dr.desc = desc; } // start from the old message
  else if (!on && dr.summary === sum && dr.desc === desc) { dr.summary = ''; dr.desc = ''; }
  dr.amend = on;
  $('#csum').value = dr.summary;
  $('#cdesc').value = dr.desc;
  updateCommitBox();
}

// ------------------------------------------------------------------ branches: checkout / fast-forward

const doCheckout = body => runAction('checkout', 'Checkout', () => post('/api/checkout', body));
const doFF = name => runAction('ff', 'Fast-forward', async () => {
  const r = await post('/api/ff', { branch: name });
  return { output: lastLine(r.output) || `${name} is up to date` };
});
const copyText = t => navigator.clipboard.writeText(t).then(() => toast('Copied'), () => toast('Copy failed'));
const findRef = (kind, name) => S.refs.find(r => r.type === kind && r.name === name);

// Merge another branch into the current one. Conflicts leave the merge in progress: the WIP panel
// then shows the conflicted files and Abort; staging them and committing finishes the merge.
// Failsafe first (the server enforces the same checks): say what blocks the merge, or show
// what will come in and ask before merging.
async function doMerge(kind, name, mode) {
  if (S.busy) return;
  let c;
  try { c = await api('/api/merge-check?' + new URLSearchParams({ kind, name })); }
  catch (e) { return showModal('Merge failed', e.message); }
  if (c.blockers.length) return showModal(`Can't merge ${name} into ${c.current || 'HEAD'} yet`, c.blockers.join('\n\n'));
  if (c.upToDate) return toast(`${c.current} already contains everything in ${name}`);
  const more = c.incoming - c.subjects.length;
  const text = `${c.incoming} commit${c.incoming == 1 ? '' : 's'} will come into ${c.current}:\n`
    + c.subjects.map(s => '  • ' + s).join('\n') + (more > 0 ? `\n  … and ${more} more` : '')
    + '\n\n' + (c.fastForward ? `${c.current} just moves forward to ${name} (fast-forward, no merge commit).`
      : `This creates a merge commit on ${c.current}. If both changed the same lines you'll resolve conflicts, or Abort.`)
    + (skipHooks() ? '\nHooks are skipped (Skip hooks is on for this repository).' : '');
  if (!await confirmModal(`Merge ${name} into ${c.current}?`, text, 'Merge')) return;
  return runAction('merge', 'Merge', async () => {
    const r = await post('/api/merge', { kind, name, mode, noVerify: skipHooks() });
    if (!r.conflicts) return r;
    showModal('Merge stopped on conflicts', conflictText(r, 'Commit to finish the merge'));
    return null;
  });
}
const conflictText = (r, finish) => `${r.conflicts.length} file${r.conflicts.length == 1 ? '' : 's'} with conflicts:\n  `
  + r.conflicts.join('\n  ')
  + `\n\nClick a conflicted file in the panel to resolve it (or keep one side), then ${finish}.\n\ngit said:\n${r.output}`;
const doAbort = async op => {
  if (!await confirmModal(`Abort the ${op}?`, `Conflict resolutions made so far are thrown away and the branch goes back to how it was before the ${op} started.`, `Abort ${op}`)) return;
  runAction('abort', `Abort ${op}`, () => post('/api/abort'));
};
const doContinue = () => runAction('continue', 'Continue rebase', async () => {
  const r = await post('/api/continue');
  if (!r.conflicts) return r;
  showModal('Rebase stopped on conflicts again', conflictText(r, 'Continue rebase'));
  return null;
});

// Delete a local branch: confirm, try the safe delete, and only if git says the branch has
// unmerged work ask again (with how many commits and how to restore) before forcing it.
async function doDeleteBranch(r) {
  const keep = r.upstream && !r.gone ? `\n\nIts remote copy ${r.upstream} is not touched.` : '';
  if (!await confirmModal(`Delete branch ${r.short}?`, `This deletes the local branch "${r.name}".${keep}`, 'Delete', true)) return;
  runAction('delete', 'Delete branch', async () => {
    let res = await post('/api/delete-branch', { branch: r.name });
    if (!res.needsForce) return res;
    const restore = `\n\nIf you need it back later:\n  git branch ${r.name} ${res.tip.slice(0, 12)}`;
    const why = res.unique
      ? `${res.unique} commit${res.unique == 1 ? ' exists' : 's exist'} only on "${r.name}" (not on any other branch, remote or tag). Deleting the branch makes ${res.unique == 1 ? 'it' : 'them'} hard to find.`
      : `git says "${r.name}" isn't merged into ${S.state.branch || 'the current branch'} or its upstream, although its commits also exist on other branches.`;
    if (!await confirmModal(`${r.short} has unmerged work`, why + restore + '\n\nDelete anyway?', 'Delete anyway', true)) return null;
    return post('/api/delete-branch', { branch: r.name, force: true });
  });
}

// ------------------------------------------------------------------ stash / new branch / discard

async function doStash() {
  const r = await promptModal('Stash changes',
    'All uncommitted changes, untracked files included, are saved in a stash and the working tree becomes clean.',
    'Stash', { placeholder: 'Message (optional)' });
  if (r) runAction('stash', 'Stash', () => post('/api/stash', { message: r.value }));
}
function doStashApply(s, pop) {
  runAction('stash', pop ? 'Pop stash' : 'Apply stash', async () => {
    const r = await post('/api/stash-apply', { index: s.index, h: s.h, pop });
    if (!r.conflicts) return r;
    showModal('Stash applied with conflicts', conflictText(r, 'you\'re done (the stash is kept: drop it once everything looks right)'));
    return null;
  });
}
async function doStashDrop(s) {
  if (!await confirmModal('Drop this stash?', `${s.msg}\n\nThe stashed changes are deleted.`, 'Drop', true)) return;
  runAction('stash', 'Drop stash', () => post('/api/stash-drop', { index: s.index, h: s.h }));
}
function stashActions(s) {
  return [
    { label: 'Apply (keep the stash)', action: () => doStashApply(s, false) },
    { label: 'Pop (apply and delete the stash)', action: () => doStashApply(s, true) },
    { sep: true },
    { label: 'Drop…', danger: true, action: () => doStashDrop(s) },
  ];
}
async function showStash(s) {
  S.sel = null;
  closeDiff();
  if (isConflictOpen()) closeConflict();
  render();
  document.querySelectorAll('.sb-item.stash').forEach(el => el.classList.toggle('on', +el.dataset.stash === s.index));
  openDrawer();
  await showDetail(s.h);
}

/** New branch at a commit (hash) or, without one, at HEAD. */
async function doCreateBranch(from, where) {
  const r = await promptModal('New branch', `Starts at ${where}.`, 'Create branch',
    { placeholder: 'branch-name', check: 'Check out the new branch', checked: true });
  if (!r || !r.value.trim()) return;
  runAction('branch', 'New branch', async () => {
    const res = await post('/api/branch', { name: r.value.trim(), from, checkout: r.checked });
    return { output: res.output || `Created ${r.value.trim()}` };
  });
}

async function doDiscard(paths) {
  const d = S.detail, all = !paths;
  const list = all ? [...new Set(d.files.map(f => f.path))] : paths;
  const shown = list.slice(0, 12).map(p => '  ' + p).join('\n') + (list.length > 12 ? `\n  … and ${list.length - 12} more` : '');
  if (!await confirmModal(`Discard changes in ${list.length} file${list.length == 1 ? '' : 's'}?`,
    `${shown}\n\nThey go back to the last commit; new untracked files are deleted. This can't be undone.\n(Stash keeps a copy instead.)`,
    'Discard', true)) return;
  runAction('discard', 'Discard', () => post('/api/discard', all ? { all: true } : { paths }));
}

/** "Merge X into <current>" entries, or none when X is the current branch / no branch is checked out. */
function mergeItems(kind, name, label) {
  const cur = S.refs.find(x => x.type === 'branch' && x.current), op = S.state && S.state.op;
  if (!cur || (kind === 'branch' && name === cur.name)) return [];
  const why = op ? ` (${op} in progress)` : '';
  return [
    { sep: true },
    { label: `Merge ${label} into ${cur.short}${why}`, disabled: !!op, action: () => doMerge(kind, name, 'default') },
  ];
}

/** Menu entries for a sidebar ref. The first enabled entry is the double-click action. */
function refActions(r) {
  if (r.type === 'branch') {
    const behind = r.behind ? ` (${r.behind} behind)` : '';
    return [
      { label: r.current ? `${r.short} is checked out` : `Check out ${r.short}`, disabled: r.current, action: () => doCheckout({ branch: r.name }) },
      r.current
        ? { label: 'Pull' + behind, disabled: !r.upstream || r.gone, action: doPull }
        : { label: r.upstream && !r.gone ? `Fast-forward from ${r.upstream}${behind}` : 'Fast-forward (no upstream)', disabled: !r.upstream || r.gone, action: () => doFF(r.name) },
      ...mergeItems('branch', r.name, r.short),
      ...prItems(r),
      { sep: true },
      { label: `New branch from ${r.short}…`, action: () => doCreateBranch(r.target, r.short) },
      { label: 'Copy branch name', action: () => copyText(r.name) },
      { label: r.current ? 'Delete (switch to another branch first)' : `Delete ${r.short}…`, disabled: r.current, danger: true, action: () => doDeleteBranch(r) },
    ];
  }
  if (r.type === 'remote') {
    const local = S.refs.find(x => x.type === 'branch' && x.name === r.short);
    return [
      local
        ? { label: local.current ? `${r.short} is checked out` : `Check out ${r.short}`, disabled: local.current, action: () => doCheckout({ branch: local.name }) }
        : { label: `Check out as local branch ${r.short}`, action: () => doCheckout({ remote: r.name }) },
      ...mergeItems('remote', r.name, r.name),
      ...prItems(r),
      { sep: true },
      { label: 'Copy branch name', action: () => copyText(r.name) },
    ];
  }
  return [{ label: 'Copy tag name', action: () => copyText(r.name) }];
}

function showMenu(x, y, items) {
  const m = $('#ctx');
  m.innerHTML = items.map((it, i) => it.sep ? '<div class="msep"></div>'
    : `<button role="menuitem" data-i="${i}"${it.disabled || S.busy ? ' disabled' : ''} class="${it.on ? 'on' : ''}${it.danger ? ' danger' : ''}">${esc(it.label)}</button>`).join('');
  m.onclick = e => {
    const b = e.target.closest('button[data-i]');
    if (!b || b.disabled) return;
    hideMenu();
    items[+b.dataset.i].action();
  };
  m.hidden = false;
  const w = m.offsetWidth, h = m.offsetHeight; // keep it on screen
  m.style.left = Math.max(4, Math.min(x, innerWidth - w - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(y, innerHeight - h - 4)) + 'px';
}
const hideMenu = () => { $('#ctx').hidden = true; };

// Visible while fetch / pull / push runs (manual or the auto-fetch when the repo opens): names the remote.
function renderNetBusy() {
  const busy = S.busy, st = S.state, el = $('#netbusy');
  const verb = { fetch: 'Fetching from', pull: 'Pulling from', push: 'Pushing to' }[busy];
  el.hidden = !verb;
  if (!verb) return;
  const cur = S.refs.find(r => r.type === 'branch' && r.current), rems = (st && st.remotes) || [];
  const where = busy === 'fetch'
    ? (rems.length === 1 ? rems[0] : rems.length ? 'all remotes' : 'remote')
    : (cur && cur.upstream) || (rems.includes('origin') ? 'origin' : rems[0] || 'remote');
  $('#netbusyT').textContent = `${verb} ${where}…`;
}

function renderActions() {
  renderNetBusy();
  const st = S.state, box = $('#actions');
  box.hidden = !st || st.readOnly;
  if (box.hidden) return;
  const cur = S.refs.find(r => r.type === 'branch' && r.current);
  const busy = S.busy, n = (k, w) => `${k} commit${k == 1 ? '' : 's'} ${w}`;
  // each button: status line under its name, tint + count bubble when there is something to do
  const set = (id, sub, { hot = false, warn = false, count = 0, title = '' } = {}) => {
    const b = $('#' + id);
    b.disabled = !!busy;
    b.classList.toggle('busy', busy === id);
    b.classList.toggle('hot', hot && busy !== id);
    b.classList.toggle('warn', warn);
    $('#' + id + 'S').textContent = busy === id ? { fetch: 'Fetching…', pull: 'Pulling…', push: 'Pushing…' }[id] : sub;
    if ($('#' + id + 'N')) $('#' + id + 'N').textContent = count && busy !== id ? count : '';
    b.title = title;
  };
  $('#pullMode').disabled = !!busy;
  const ago = st.lastFetch ? rel(st.lastFetch) : 'never';
  set('fetch', S.autoFetchFailed ? 'auto-fetch paused' : st.lastFetch ? ago : 'never fetched', {
    warn: S.autoFetchFailed,
    title: `Fetch all remotes · last fetch ${ago}`
      + ` · auto every ${S.autoFetch} min${S.autoFetchFailed ? ' (paused after an error: click to retry)' : ''}`,
  });
  const modes = { ff: 'fast-forward only', merge: 'merge', rebase: 'rebase' };
  if (!cur) set('pull', 'no branch', { title: 'No branch checked out' });
  else if (cur.gone) set('pull', 'upstream deleted', { warn: true, title: `${cur.upstream} was deleted on the remote: nothing to pull` });
  else if (!cur.upstream) set('pull', 'no upstream', { title: `${cur.short} has no upstream: nothing to pull` });
  else set('pull', cur.upstream, {
    hot: !!cur.behind, count: cur.behind,
    title: `Pull from ${cur.upstream} (${modes[S.pullMode]})` + (cur.behind ? ` · ${n(cur.behind, 'behind')}` : ' · up to date'),
  });
  if (!cur) set('push', 'no branch', { title: 'No branch checked out' });
  else if (!cur.upstream || cur.gone) set('push', 'publish branch', { hot: true, title: `Push and publish ${cur.short}` });
  else set('push', cur.upstream, {
    hot: !!cur.ahead, count: cur.ahead,
    title: `Push to ${cur.upstream}` + (cur.ahead ? ` · ${n(cur.ahead, 'ahead')}` : ' · nothing to push'),
  });
  document.querySelectorAll('#pullMenu button').forEach(b => b.classList.toggle('on', b.dataset.mode === S.pullMode));
  updateCommitBox();
  if (isConflictOpen()) updateConflictBar();
}

// ------------------------------------------------------------------ diff overlay

async function openDiff(fi) {
  const d = S.detail, f = d && d.files[fi];
  if (!f) return;
  if (d.wip && f.st === 'U' && !d.readOnly) return openConflict(f.path); // conflicts open the editor
  document.querySelectorAll('.files li').forEach(li => li.classList.toggle('on', +li.dataset.f === fi));
  $('#diff').hidden = false;
  const where = !d.wip ? d.h.slice(0, 7) : f.area === 'staged' ? 'staged' : 'working tree';
  $('#dtitle').innerHTML = `<span class="st st-${f.st}">${f.st}</span> ${esc(f.old ? f.old + ' → ' + f.path : f.path)} <span class="mut mono" style="font-weight:400">${where}</span>`;
  const body = $('#dbody');
  body.innerHTML = '<div class="empty">Loading…</div>';
  body.scrollTop = 0;
  const t = ++S.ftok, q = new URLSearchParams({ h: d.wip ? 'WIP' : d.h, path: f.path });
  if (f.old) q.set('old', f.old);
  if (d.wip && f.area) q.set('area', f.area);
  try {
    const r = await api('/api/diff?' + q);
    if (t !== S.ftok) return;
    body.innerHTML = diffHtml(r.diff, f.path) + (r.truncated ? '<div class="empty">Diff truncated (too large)</div>' : '');
  } catch (e) { if (t === S.ftok) body.innerHTML = `<div class="empty err">${esc(e.message)}</div>`; }
}
// ------------------------------------------------------------------ conflict editor

// CE: the file open in the editor. results[k] = chosen/edited lines for the k-th conflict (null = open).
const CE = { path: null, data: null, parsed: null, results: [], manual: false };
const isConflictOpen = () => !$('#cedit').hidden;

async function doResolveSide(path, side) {
  const s = (CE.path === path && CE.data ? CE.data.sides : S.detail && S.detail.sides);
  if (!s) return;
  const keep = s[side], drop = s[side === 'ours' ? 'theirs' : 'ours'];
  const stages = CE.path === path && CE.data ? CE.data.stages : null;
  const deletes = stages && !stages.includes(side === 'ours' ? 2 : 3);
  if (!await confirmModal(`Use ${keep.name}'s version?`,
    `"${path}" becomes exactly the version from ${keep.name} (${keep.short})`
    + (deletes ? ', which deleted it: the file will be removed' : '')
    + `.\nThe changes from ${drop.name} in this file are dropped.\n\nThe file is then marked resolved (staged).`, `Use ${keep.short}`)) return;
  runAction('resolve', 'Resolve', async () => {
    const r = await post('/api/resolve', { path, side });
    if (CE.path === path) closeConflict();
    return { output: `${path} resolved with ${keep.name}'s version` + (r.output ? '' : '') };
  });
}

async function openConflict(path) {
  closeDiff();
  const t = ++S.ftok;
  Object.assign(CE, { path, data: null, parsed: null, results: [], manual: false });
  $('#cedit').hidden = false;
  $('#ctitle').innerHTML = `<span class="st st-U">U</span> ${esc(path)}`;
  $('#cbody').innerHTML = '<div class="empty">Loading…</div>';
  updateConflictBar();
  let d;
  try { d = await api('/api/conflict?' + new URLSearchParams({ path })); }
  catch (e) { if (t === S.ftok) $('#cbody').innerHTML = `<div class="empty err">${esc(e.message)}</div>`; return; }
  if (t !== S.ftok) return;
  CE.data = d;
  CE.parsed = d.text != null ? parseConflicts(d.text) : null;
  CE.manual = !!CE.parsed && (!CE.parsed.ok || !CE.parsed.conflicts); // no usable markers: edit by hand
  renderConflict();
}
function closeConflict() {
  $('#cedit').hidden = true;
  CE.path = null;
  S.ftok++;
}

const linesHtml = lines => lines.length ? esc(lines.join('\n')) : '<span class="mut">(nothing)</span>';
function textSegHtml(lines) {
  if (lines.length <= 8) return `<pre class="ctext">${esc(lines.join('\n'))}</pre>`;
  return `<pre class="ctext">${esc(lines.slice(0, 3).join('\n'))}</pre>`
    + `<details class="cfold"><summary>⋯ ${lines.length - 6} unchanged lines</summary><pre class="ctext">${esc(lines.slice(3, -3).join('\n'))}</pre></details>`
    + `<pre class="ctext">${esc(lines.slice(-3).join('\n'))}</pre>`;
}
function blockHtml(b, k, s) {
  const res = CE.results[k];
  const side = (key, lines) => `<div class="cside ${key}"><div class="clabel">${esc(s[key].name)} <span class="mut">(${esc(s[key].short)})</span></div><pre>${linesHtml(lines)}</pre></div>`;
  return `<div class="cblock${res ? ' done' : ''}" data-k="${k}">`
    + `<div class="chead"><b>Conflict ${k + 1} of ${CE.parsed.conflicts}</b>${res ? '<span class="add">resolved</span>' : ''}<span class="cbtns">`
    + `<button class="btn sm" data-pick="ours">Take ${esc(s.ours.short)}</button>`
    + `<button class="btn sm" data-pick="theirs">Take ${esc(s.theirs.short)}</button>`
    + `<button class="btn sm" data-pick="both">Take both</button></span></div>`
    + `<div class="csides">${side('ours', b.ours)}${side('theirs', b.theirs)}</div>`
    + (res ? `<div class="cresult"><div class="clabel">Result <span class="mut">(you can edit it)</span><button class="btn sm" data-undo>Undo</button></div>`
      + `<textarea data-k="${k}" spellcheck="false" rows="${Math.min(Math.max(res.length, 2), 24)}">${esc(res.join('\n'))}</textarea></div>` : '')
    + '</div>';
}
function renderConflict() {
  const d = CE.data, p = CE.parsed, body = $('#cbody'), scroll = body.scrollTop;
  let html;
  if (!p) {
    const why = d.missing ? 'This file was deleted on one side' : d.binary ? 'This is a binary (or non-UTF-8) file' : 'This file is too large to edit here';
    html = `<div class="cnote">${why}. Keep one whole version with the buttons above.</div>`;
  } else if (CE.manual) {
    html = `<div class="cnote">${p.ok ? 'No conflict markers left in this file. Check it, edit if needed, then save to mark it resolved.'
      : "The conflict markers in this file couldn't be read automatically. Edit it by hand (remove every <<<<<<< ======= >>>>>>> line), then save."}</div>`
      + `<textarea id="cmanual" class="cmanual" spellcheck="false">${esc(d.text)}</textarea>`;
  } else {
    let k = 0;
    html = p.segs.map(seg => seg.type === 'text' ? textSegHtml(seg.lines) : blockHtml(seg, k++, d.sides)).join('');
  }
  body.innerHTML = html;
  body.scrollTop = scroll;
  updateConflictBar();
}
function updateConflictBar() {
  const d = CE.data, p = CE.parsed;
  const s = d && d.sides, busy = !!S.busy || !d;
  for (const [id, key] of [['#cours', 'ours'], ['#ctheirs', 'theirs']]) {
    const b = $(id);
    b.textContent = s ? `Use ${s[key].short} for whole file` : '…';
    b.title = s ? `Keep ${s[key].name}'s version of the whole file` : '';
    b.disabled = busy;
  }
  const structured = p && p.ok && !CE.manual;
  const left = structured ? p.conflicts - CE.results.filter(Boolean).length : 0;
  $('#cleft').textContent = structured ? (left ? `${left} of ${p.conflicts} left` : 'All resolved') : '';
  $('#csave').hidden = !p;
  $('#csave').disabled = busy || (structured && left > 0);
}
function saveConflict() {
  const p = CE.parsed, path = CE.path;
  if (!p || !path) return;
  const content = CE.manual ? $('#cmanual').value.replace(/\r?\n/g, p.eol) : buildResult(p, CE.results);
  if (content == null) return;
  return runAction('resolve', 'Resolve', async () => {
    await post('/api/resolve-content', { path, content });
    if (CE.path === path) closeConflict();
    return { output: `${path} marked resolved` };
  });
}

function closeDiff() {
  $('#diff').hidden = true;
  S.ftok++;
  document.querySelectorAll('.files li.on').forEach(li => li.classList.remove('on'));
}

// ------------------------------------------------------------------ sidebar + header

function renderSidebar() {
  if (drag) { S.sidebarPending = true; return; } // re-rendering would cancel the drag in progress
  const q = S.sbq.toLowerCase(), ok = r => !q || r.name.toLowerCase().includes(q);
  const item = r => {
    const br = r.type !== 'tag', open = br && S.sbPanel === `${r.type}:${r.name}`;
    return `<div class="sb-item${r.current ? ' cur' : ''}${S.idx.has(r.target) ? '' : ' off'}${open ? ' open' : ''}" data-t="${r.target}" data-kind="${r.type}" data-name="${esc(r.name)}"${br ? ' draggable="true"' : ''} title="${esc(r.name)}${r.upstream ? ' → ' + esc(r.upstream) : ''}${br ? '\nClick for details, double-click to check out, drag onto a branch to merge, right-click for more' : ''}">`
      + `<span class="nm">${esc(r.short)}</span>${prBadge(r)}<span class="ab">${r.gone ? 'gone' : (r.ahead ? '↑' + r.ahead : '') + (r.behind ? ' ↓' + r.behind : '')}</span></div>`;
  };
  const sec = (key, title, list, inner) => `<details data-k="${key}"${S.closed.has(key) ? '' : ' open'}><summary>${title}<span class="cnt">${list.length}</span></summary>${inner}</details>`;
  const loc = S.refs.filter(r => r.type === 'branch' && ok(r));
  const rem = S.refs.filter(r => r.type === 'remote' && ok(r));
  const tags = S.refs.filter(r => r.type === 'tag' && ok(r)).reverse();
  const byRem = {};
  for (const r of rem) (byRem[r.remote] = byRem[r.remote] || []).push(r);
  const side = $('#side'), scroll = side.scrollTop, focused = document.activeElement && document.activeElement.id === 'sbq';
  side.innerHTML = `<div class="sf"><input id="sbq" placeholder="Filter refs" value="${esc(S.sbq)}" autocomplete="off" spellcheck="false"></div>`
    + sec('local', 'Local', loc, loc.map(item).join(''))
    + sec('remote', 'Remote', rem, Object.keys(byRem).map(k => `<div class="sb-sub">${esc(k)}</div>` + byRem[k].map(item).join('')).join(''))
    + sec('tags', 'Tags', tags, tags.map(item).join(''))
    + sec('stashes', 'Stashes', S.stashes, S.stashes.map(s => `<div class="sb-item stash${S.detail && S.detail.h === s.h ? ' on' : ''}" data-stash="${s.index}" title="${esc(s.msg)}\n${absd(s.t)}\nClick to view, double-click to apply, right-click for more"><span class="nm">${esc(s.msg.replace(/^(WIP on|On) [^:]*: /, ''))}</span><span class="ab">${rel(s.t)}</span></div>`).join(''));
  side.scrollTop = scroll;
  renderBranchPanel();
  ciDecorate('side');
  jiraSidebar(); // the panel's Jira line
  if (focused) { const i = $('#sbq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}
// ------------------------------------------------------------------ branch panel

/*
 * Click a branch in the sidebar: its details in a panel beside the sidebar, level with the
 * branch. Click it again, press Esc or click elsewhere to close. Its pull request comes from here;
 * the CI and Jira lines are filled by ci.js / jira.js (ciDecorate, jiraSidebar).
 */
const BP = (() => {
  const el = document.createElement('aside');
  el.id = 'sbpanel';
  el.hidden = true;
  document.body.appendChild(el);
  return el;
})();
const panelRef = () => { if (!S.sbPanel) return null; const [kind, ...n] = S.sbPanel.split(':'); return findRef(kind, n.join(':')); };
function renderBranchPanel() {
  const r = panelRef();
  if (!r) { S.sbPanel = null; BP.hidden = true; BP.innerHTML = ''; return; }
  const kind = r.type === 'remote' ? 'Remote branch' : r.current ? 'Checked out' : 'Local branch';
  BP.innerHTML = `<div class="sbp-head"><span class="sbp-kind">${kind}</span><button class="ib" data-sbclose title="Close (Esc)">`
    + '<svg class="ic" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button>'
    + `<div class="sbp-name" title="${esc(r.name)}">${esc(r.short)}</div></div>` + branchMore(r);
  BP.hidden = false;
  placeBranchPanel();
  ciPanel(r.target); // remote branches' checks are only asked for now (local ones come with the page)
}
/** Level with its branch in the sidebar, kept inside the window. */
function placeBranchPanel() {
  if (BP.hidden) return;
  const it = [...document.querySelectorAll('#side .sb-item.open')][0], side = $('#side').getBoundingClientRect();
  BP.style.left = side.right + 8 + 'px';
  const want = it ? it.getBoundingClientRect().top - 10 : side.top + 8;
  BP.style.top = Math.max(side.top + 4, Math.min(want, innerHeight - BP.offsetHeight - 10)) + 'px';
}
function closeBranchPanel() {
  if (!S.sbPanel) return;
  S.sbPanel = null;
  renderSidebar();
}
BP.addEventListener('click', e => {
  if (e.target.closest('[data-sbclose]')) return closeBranchPanel();
  if (e.target.closest('[data-jopen]')) return setTimeout(closeBranchPanel, 0); // the ticket opens in the drawer (jira.js)
  if (e.target.closest('[data-prcreate]')) { const r = panelRef(); closeBranchPanel(); if (r) openPrDrawer(r); }
});
// elsewhere: close (not for its own menus: Move to… and the checks popover)
document.addEventListener('mousedown', e => {
  if (!S.sbPanel || e.target.closest('#sbpanel, #ctx, #cipop, #side .sb-item[data-kind="branch"], #side .sb-item[data-kind="remote"]')) return;
  closeBranchPanel();
});
$('#side').addEventListener('scroll', placeBranchPanel);
addEventListener('resize', placeBranchPanel);

function branchMore(r) {
  let h = `<div class="sb-more" data-for="${esc(r.type + ':' + r.name)}" data-t="${r.target}">`;
  if (PR.on && !PR.done) h += sbmRow(PR_IC, 'Pull request', '<span class="sbm-load"><i class="sbm-spin"></i>Loading pull request…</span>');
  else if (PR.on && PR.github) {
    const p = prOf(r), onGithub = r.type === 'remote' || (r.upstream && !r.gone), live = p && (p.state === 'open' || p.state === 'draft');
    const create = !live && onGithub && !(S.state && S.state.readOnly) ? '<button class="sbm-lnk" data-prcreate>Create pull request…</button>' : '';
    let v;
    if (p) {
      const tip = `#${p.number} ${p.state} · ${p.head.ref} → ${p.base.ref}${p.author ? ' · by ' + p.author : ''}\nOpen on GitHub`;
      const labels = (p.labels || []).map(l => `<span class="sbm-label"${l.color ? ` style="--lc:#${l.color}"` : ''}>${esc(l.name)}</span>`).join('');
      v = `<a href="${esc(p.url)}" target="_blank" class="sbm-pr" title="${esc(tip)}"><span class="prb ${p.state}">${p.number} · ${esc(p.state)}</span><span class="sbm-t">${esc(p.title)}</span></a>`
        + `<span class="sbm-sub">into <b>${esc(p.base.ref)}</b>${create ? ' · ' + create : ''}</span>`
        + (p.reviewers && p.reviewers.length ? `<span class="sbm-sub">Review requested: ${p.reviewers.map(n => `<b>${esc(n)}</b>`).join(', ')}</span>` : '')
        + (labels ? `<span class="sbm-labels">${labels}</span>` : '');
    } else v = `<span><span class="mut">No pull request</span>${create ? ' · ' + create : ''}</span>`;
    h += sbmRow(PR_IC, 'Pull request', v);
  }
  return h + '<div class="sbm-ci"></div><div class="sbm-jira"></div></div>';
}
/** One line of a branch's details: an icon (its name on hover) and what it says. ci.js and jira.js build theirs alike. */
function sbmRow(icon, label, v) {
  return `<div class="sbm-row"><span class="sbm-ic" title="${esc(label)}">${icon}</span><div class="sbm-v">${v}</div></div>`;
}
function renderHeader() {
  const st = S.state;
  $('#repo').textContent = st.repo;
  $('#repo').title = st.path + '\n' + (st.branch || (st.head ? 'detached @ ' + st.head.slice(0, 7) : 'no commits')) + (st.op ? ` · ${st.op} in progress` : '');
  document.title = st.repo + ' · evolve-graph';
}

// ------------------------------------------------------------------ GitHub pull requests (desktop app)

// Each branch of a GitHub remote shows its pull request (local branches: their upstream's).
// The desktop app's main process asks GitHub; this page never sees the token.
const PR = { on: DESKTOP && !!window.pullRequests, prs: {}, github: false, sig: '', at: 0, loading: null, warned: false };
const PR_IC = '<svg class="ic" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="12.5" r="1.6"/><path d="M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.8"/><path d="M9.3 3 7.8 4.5 9.3 6" stroke-linejoin="round"/></g></svg>';
const prOf = r => PR.prs[`${r.type}:${r.name}`];
function prBadge(r) {
  const p = PR.on && r.type === 'remote' && prOf(r); // local branches: in their details (click)
  if (!p) return '';
  const tip = `Pull request #${p.number} (${p.state}): ${p.title}\n${p.head.ref} → ${p.base.ref}${p.author ? ' · by ' + p.author : ''}\nClick to open on GitHub`;
  return `<a class="prb ${p.state}" data-pr href="${esc(p.url)}" target="_blank" draggable="false" title="${esc(tip)}">${PR_IC}${p.number}</a>`;
}
/** Asks again when the branches changed, a minute passed, or `fresh` (after Push / Create). */
async function loadPrs(fresh) {
  if (!PR.on || !S.refs.length) return;
  while (PR.loading) await PR.loading;
  const refs = S.refs.filter(r => r.type === 'branch' || r.type === 'remote')
    .map(({ type, name, short, remote, upstream, gone, target }) => ({ type, name, short, remote, upstream, gone, target }));
  const sig = refs.map(r => `${r.type}:${r.name}>${r.upstream || ''}@${r.target}`).join('|');
  if (!fresh && sig === PR.sig && Date.now() - PR.at < 60000) return;
  PR.sig = sig; PR.at = Date.now();
  PR.loading = (async () => {
    let r = null;
    try { r = await window.pullRequests.list(refs, !!fresh); } catch { /* main process predates PRs */ }
    if (r && r.ok) Object.assign(PR, { prs: r.prs, github: r.github });
    else if (r && r.notConnected) Object.assign(PR, { prs: {}, github: false });
    else if (r && !PR.warned) { PR.warned = true; toast(`Pull requests: ${lastLine(r.error)}`); }
    PR.done = true; // the first answer is in: no more "Loading…"
    renderSidebar();
  })();
  try { await PR.loading; } finally { PR.loading = null; }
}
setInterval(() => { if (!document.hidden) loadPrs(); }, 60000);

/** Context menu entries for a branch: open its pull request, or create one. */
function prItems(r) {
  if (!PR.on || !PR.github) return [];
  const p = prOf(r), live = p && (p.state === 'open' || p.state === 'draft');
  const onGithub = r.type === 'remote' || (r.upstream && !r.gone);
  return [
    { sep: true },
    ...(p ? [{ label: `Open pull request #${p.number} (${p.state})`, action: () => window.open(p.url) }] : []),
    ...(live ? [] : [onGithub ? { label: 'Create pull request…', action: () => openPrDrawer(r) } : { label: 'Create pull request (push the branch first)', disabled: true }]),
  ];
}
/** After a Push: offer a pull request for the branch when it has none open yet. */
async function offerPr() {
  if (!PR.on) return;
  const cur = S.refs.find(r => r.type === 'branch' && r.current);
  if (!cur || !cur.upstream || cur.gone || /^(main|master|develop|dev|trunk)$/.test(cur.name)) return;
  await loadPrs(true);
  const p = prOf(cur);
  if (!PR.github || (p && (p.state === 'open' || p.state === 'draft'))) return; // the badge shows it
  toastAction(`Pushed ${cur.short} to ${cur.upstream}.`, 'Create pull request…', () => openPrDrawer(cur), 12000);
}
function toastAction(m, label, fn, ms = 8000) {
  const t = $('#toast');
  t.innerHTML = `${esc(m)} <button class="btn sm tact">${esc(label)}</button>`;
  t.querySelector('button').onclick = () => { t.style.display = 'none'; fn(); };
  t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => t.style.display = 'none', ms);
}

// The Create pull request form, in the drawer (pin, resize and Esc like a commit): base repository
// (a fork's parent first) and branch, title, description (the repository's pull request template,
// Write / Preview), draft; below it the commits and changed files the pull request would hold
// (GitHub's compare), each file's diff in the diff view. Title and description start from the
// Jira issue in the branch name if any.
const PD = { ref: null, data: null, busy: false, tok: 0, auto: '', tplSel: '', cmp: null, ctok: 0 };
const prOpen = () => !!$('#detail .prpanel');
function prPanel(body) {
  const sub = PD.ref.type === 'remote' ? PD.ref.name : PD.ref.short;
  return `<div class="prpanel" data-tok="${PD.tok}"><div class="dhead"><span class="dkind">New pull request</span>`
    + `<code class="dsha" title="${esc(sub)}">${esc(sub)}</code><span class="sp"></span>`
    + `<button class="ib" data-prreload title="Compare again with GitHub">↻</button>${dbtn('tree', IC.tree, treeTitle(), S.fileTree)}${drawerBtns()}</div>`
    + `<div class="prmain" id="prbody">${body}</div><div id="prcmp"></div>`
    + '<div class="prfoot"><span class="prerr" id="prerr"></span><button class="btn" id="prcancel">Cancel</button>'
    + '<button class="btn primary" id="prgo" title="Create pull request (Ctrl+Enter)" disabled>Create pull request</button></div></div>';
}
async function openPrDrawer(r) {
  const tok = ++PD.tok;
  Object.assign(PD, { ref: { type: r.type, name: r.name, short: r.short, remote: r.remote, upstream: r.upstream, gone: r.gone }, data: null, busy: false, cmp: null });
  showPanel(prPanel('<div class="mut prwait">Asking GitHub…</div>'));
  let d;
  try { d = await window.pullRequests.defaults(PD.ref); } catch (e) { d = { ok: false, error: e.message }; }
  if (tok !== PD.tok || !$(`#detail .prpanel[data-tok="${tok}"]`)) return;
  if (!d || !d.ok) {
    $('#prbody').innerHTML = `<div class="prerr">${esc(d && d.notConnected ? 'Connect GitHub on Home (Integrations) first.' : (d && d.error) || 'GitHub did not answer.')}</div>`;
    return;
  }
  PD.data = d;
  const t0 = d.targets[0];
  $('#prbody').innerHTML = `<div class="prf"><label>From</label><div class="prfrom"><code class="bn">${esc(d.head.slug)}</code><code class="bn">${esc(d.head.branch)}</code></div></div>`
    + `<div class="prf"><label for="prrepo">Into</label>${d.targets.length > 1
      ? `<select id="prrepo">${d.targets.map((t, i) => `<option value="${i}">${esc(t.slug)}${i === 0 && t.slug !== d.head.slug ? ' (parent)' : ''}</option>`).join('')}</select>`
      : `<div class="prfrom"><code class="bn">${esc(t0.slug)}</code></div>`}</div>`
    + '<div class="prf"><label for="prbase">Base branch</label><select id="prbase"></select></div>'
    + `<div class="prf"><label for="prtitle">Title</label><input id="prtitle" autocomplete="off" value="${esc(d.title)}"></div>`
    + '<div class="prf"><div class="prtabs"><label for="prdesc">Description</label>'
    + '<select id="prtpl" class="prtpl" title="The repository\'s pull request template" hidden></select><span class="sp"></span>'
    + '<button class="prtab on" data-prtab="write" title="Write (Ctrl+Shift+P switches)">Write</button><button class="prtab" data-prtab="preview" title="Preview (Ctrl+Shift+P switches)">Preview</button></div>'
    + '<textarea id="prdesc" rows="9" placeholder="What changed and why (Markdown)"></textarea>'
    + '<div class="rich prprev" id="prprev" tabindex="0" hidden></div></div>'
    + '<label class="chk"><input type="checkbox" id="prdraft"> Create as a draft</label>'
    + (d.issue ? `<div class="mut prjira">Title from Jira <a href="${esc(d.issue.url)}" target="_blank">${esc(d.issue.key)}</a>, linked in the description</div>` : '');
  fillBases();
  fillTemplates();
  setPrBody(prBodyFor(prTemplate()));
  $('#prgo').disabled = false;
  const ti = $('#prtitle');
  ti.focus();
  ti.setSelectionRange(ti.value.length, ti.value.length);
  prCompare();
}
const prTarget = () => PD.data.targets[$('#prrepo') ? +$('#prrepo').value : 0];
function fillBases() {
  const t = prTarget(), same = t.slug.toLowerCase() === PD.data.head.slug.toLowerCase();
  const names = t.branches.filter(b => !(same && b === PD.data.head.branch));
  if (!names.includes(t.defaultBranch)) names.unshift(t.defaultBranch);
  // the base used last time for this repository (e.g. dev), else its default branch
  let last = null;
  try { last = localStorage.getItem('gg:prBase:' + t.slug.toLowerCase()); } catch { /* storage unavailable */ }
  const pick = last && names.includes(last) && !(same && last === PD.data.head.branch) ? last : t.defaultBranch;
  $('#prbase').innerHTML = names.map(b => `<option${b === pick ? ' selected' : ''}>${esc(b)}</option>`).join('');
}

// ---- the description: Jira link + the repository's pull request template

// the target repository's templates in the picker (hidden when it has none); the first is chosen
function fillTemplates() {
  const list = prTarget().templates || [], sel = $('#prtpl');
  sel.innerHTML = list.map((t, i) => `<option value="${i}" title="${esc(t.path)}">Template: ${esc(t.name)}</option>`).join('')
    + '<option value="">No template</option>';
  sel.hidden = !list.length;
  sel.value = list.length ? '0' : '';
  PD.tplSel = sel.value;
}
const prTemplate = () => { const v = $('#prtpl').value; return v === '' ? null : (prTarget().templates || [])[+v] || null; };
const prBodyFor = tpl => [PD.data.body, tpl && tpl.body.trim()].filter(Boolean).join('\n\n');
function setPrBody(v) {
  $('#prdesc').value = v;
  PD.auto = v;
  if (!$('#prprev').hidden) prPreview();
}
// another template: replaces the description, after asking when it was edited
async function applyTemplate() {
  const sel = $('#prtpl'), tpl = prTemplate(), next = prBodyFor(tpl), cur = $('#prdesc').value;
  if (cur === next) { PD.tplSel = sel.value; return; }
  if (cur !== PD.auto && cur.trim()) {
    const ok = await confirmModal('Replace the description?', `The description was edited. Replace it with ${tpl ? `the "${tpl.name}" template` : 'the description without a template'}?`, 'Replace');
    if (!prOpen()) return;
    if (!ok) { sel.value = PD.tplSel; return; }
  }
  PD.tplSel = sel.value;
  setPrBody(next);
}
// Write / Preview of the description (GitHub flavoured Markdown)
function prPreview() {
  const ta = $('#prdesc'), pv = $('#prprev');
  pv.innerHTML = ta.value.trim() ? markdown(ta.value) : '<p class="mut">Nothing to preview.</p>';
}
function prTab(preview) {
  const ta = $('#prdesc'), pv = $('#prprev');
  if (!ta || !pv) return;
  if (preview) {
    prPreview();
    pv.style.minHeight = ta.offsetHeight + 'px';
  }
  ta.hidden = preview;
  pv.hidden = !preview;
  document.querySelectorAll('#prbody [data-prtab]').forEach(b => b.classList.toggle('on', (b.dataset.prtab === 'preview') === preview));
  (preview ? pv : ta).focus();
}

// ---- what goes in: commits and changed files (GitHub's compare of base...branch)

async function prCompare(fresh) {
  const box = $('#prcmp');
  if (!box || !PD.data) return;
  const tok = ++PD.ctok, t = prTarget(), base = $('#prbase').value;
  PD.cmp = null;
  closeDiff();
  if (!window.pullRequests.compare) {
    box.innerHTML = '<div class="dsec mut">Restart evolve-graph (View → Restart App) to see the commits and files here.</div>';
    return;
  }
  box.innerHTML = `<div class="dsec mut">Comparing ${esc(base)} with ${esc(PD.data.head.branch)}…</div>`;
  let r;
  try { r = await window.pullRequests.compare({ ref: PD.ref, slug: t.slug, base, fresh: !!fresh }); } catch (e) { r = { ok: false, error: e.message }; }
  if (tok !== PD.ctok || !prOpen()) return;
  if (!r || !r.ok) {
    box.innerHTML = `<div class="dsec prerr">Could not compare: ${esc((r && r.error) || 'GitHub did not answer.')}</div>`;
    return;
  }
  PD.cmp = { ...r, base };
  renderCompare();
}
function renderCompare() {
  const box = $('#prcmp'), c = PD.cmp;
  if (!box || !c) return;
  const head = esc(PD.data.head.branch), base = esc(c.base), n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const warn = !c.total ? `<div class="prwarn">${base} already has every commit of ${head}: nothing to merge.</div>`
    : c.behind ? `<div class="note">${head} is ${n(c.behind, 'commit')} behind ${base}.</div>` : '';
  const commits = c.commits.map(k => `<li data-prc="${esc(k.h)}" title="${esc(k.body)}\n\n${esc(k.an)} · ${absd(k.t)}${S.idx.has(k.h) ? '\nClick to show it in the graph' : ''}">`
    + `<code class="pch">${esc(k.h.slice(0, 7))}</code><span class="pcs">${esc(k.s)}</span>${avatar(k.an, k.ae)}<span class="mut pct">${rel(k.t)}</span></li>`).join('');
  box.innerHTML = `<div class="prcsec"><div class="fhead"><span>${n(c.total, 'commit')}</span><span class="mut prcm">into ${base}</span></div>${warn}`
    + (c.commits.length ? `<ul class="files prcommits">${commits}</ul>` : '')
    + (c.total > c.commits.length ? `<div class="note">GitHub lists the first ${c.commits.length} only.</div>` : '') + '</div>'
    + (c.files.length ? `<div class="prcsec">${filesBlock(c.files, c.moreFiles ? 'GitHub lists the first 300 files only.' : '')}</div>` : '');
}
// a changed file's diff in the diff view (from GitHub, as the pull request will show it)
function prDiff(i) {
  const f = PD.cmp && PD.cmp.files[i];
  if (!f) return;
  S.ftok++;
  document.querySelectorAll('#prcmp .files li[data-f]').forEach(li => li.classList.toggle('on', +li.dataset.f === i));
  $('#diff').hidden = false;
  $('#dtitle').innerHTML = `<span class="st st-${f.st}">${f.st}</span> ${esc(f.old ? f.old + ' → ' + f.path : f.path)} <span class="mut mono" style="font-weight:400">${esc(PD.cmp.base)}…${esc(PD.data.head.branch)}</span>`;
  const body = $('#dbody');
  body.scrollTop = 0;
  body.innerHTML = f.patch ? diffHtml(f.patch, f.path) + (f.cut ? '<div class="empty">Diff truncated (too large)</div>' : '')
    : `<div class="empty">${f.bin ? 'Binary file' : f.nopatch ? 'GitHub sends no diff for this file (too large)' : f.old ? 'Renamed without changes' : 'No textual changes'}</div>`;
}
// a commit of the pull request: scroll the graph to it (the form stays)
function prShowCommit(h) {
  const i = S.idx.get(h);
  if (i == null) return toast('That commit is not in the graph (Fetch to get it).');
  center(i);
  S.flash = h; // highlighted for a moment (not selected: the drawer keeps the form)
  render();
  clearTimeout(prShowCommit.t);
  prShowCommit.t = setTimeout(() => { S.flash = null; schedule(); }, 1800);
}

// Leaving the form: an empty drawer stays when pinned, else the drawer closes.
function closePrDrawer() {
  PD.tok++; PD.ctok++;
  if (!prOpen()) return;
  closeDiff();
  setDetailEmpty('Select a commit');
  if (!S.pinned) closeDrawer();
}
async function submitPr() {
  if (!PD.data || PD.busy || !prOpen()) return;
  const t = prTarget(), title = $('#prtitle').value.trim();
  if (!title) { $('#prerr').textContent = 'Enter a title.'; $('#prtitle').focus(); return; }
  PD.busy = true;
  const tok = PD.tok;
  $('#prgo').disabled = true;
  $('#prgo').textContent = 'Creating…';
  $('#prerr').textContent = '';
  let r;
  try {
    r = await window.pullRequests.create({ ref: PD.ref, slug: t.slug, base: $('#prbase').value, title, body: $('#prdesc').value, draft: $('#prdraft').checked });
  } catch (e) { r = { ok: false, error: e.message }; }
  PD.busy = false;
  const here = tok === PD.tok && prOpen(); // the form may have been closed meanwhile
  if (here) {
    $('#prgo').disabled = false;
    $('#prgo').textContent = 'Create pull request';
  }
  if (!r || !r.ok) {
    const msg = (r && r.error) || 'GitHub did not answer.';
    if (here) $('#prerr').textContent = msg; else toast(`Pull request not created: ${msg}`);
    return;
  }
  try { localStorage.setItem('gg:prBase:' + t.slug.toLowerCase(), r.pr.base.ref); } catch { /* storage unavailable */ }
  if (here) closePrDrawer();
  toastAction(`Opened pull request #${r.pr.number}${r.pr.state === 'draft' ? ' (draft)' : ''}.`, 'Open on GitHub', () => window.open(r.pr.url), 12000);
  loadPrs(true);
}
// Keys inside the form; true when handled. Esc in the description only leaves it (never loses text).
function prKey(e) {
  if (!e.target.closest || !e.target.closest('#detail .prpanel')) return false;
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (!$('#ctx').hidden) return false; // a menu closes first
    e.preventDefault();
    if (e.target.id === 'prdesc' || e.target.id === 'prprev') e.target.blur();
    else if (!$('#diff').hidden) closeDiff();
    else closePrDrawer();
    return true;
  }
  if (e.key === 'Enter' && mod) { e.preventDefault(); submitPr(); return true; }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'p' && $('#prdesc')) { e.preventDefault(); prTab(!$('#prdesc').hidden); return true; }
  if (e.key === 'Enter' && e.target.id === 'prtitle') { e.preventDefault(); $('#prdesc').hidden ? $('#prprev').focus() : $('#prdesc').focus(); return true; }
  return false;
}
$('#detail').addEventListener('click', e => {
  if (!e.target.closest('.prpanel')) return;
  const tab = e.target.closest('[data-prtab]');
  if (tab) { e.preventDefault(); return prTab(tab.dataset.prtab === 'preview'); }
  if (e.target.closest('[data-prreload]')) return prCompare(true);
  const f = e.target.closest('#prcmp li[data-f]');
  if (f) return prDiff(+f.dataset.f);
  const c = e.target.closest('[data-prc]');
  if (c) return prShowCommit(c.dataset.prc);
  if (e.target.closest('#prcancel')) return closePrDrawer();
  if (e.target.closest('#prgo')) return submitPr();
});
$('#detail').addEventListener('change', e => {
  if (!PD.data || !e.target.closest('.prpanel')) return;
  if (e.target.id === 'prrepo') {
    const kept = $('#prdesc').value !== PD.auto; // an edited description stays
    fillBases();
    fillTemplates();
    if (!kept) setPrBody(prBodyFor(prTemplate()));
    prCompare();
  } else if (e.target.id === 'prbase') prCompare();
  else if (e.target.id === 'prtpl') applyTemplate();
});

// ------------------------------------------------------------------ search

function doSearch(quiet) {
  const q = $('#q').value.trim().toLowerCase();
  S.matches = [];
  if (q) S.commits.forEach((c, i) => {
    if (!c.wip && (c.s.toLowerCase().includes(q) || c.an.toLowerCase().includes(q) || c.h.startsWith(q) || c.refs.some(r => r.name.toLowerCase().includes(q)))) S.matches.push(i);
  });
  S.mset = new Set(S.matches);
  S.mi = -1;
  $('#qn').textContent = q ? (S.matches.length ? S.matches.length + ' found' : 'none') : '';
  if (!quiet) render();
}
function nextMatch(dir) {
  if (!S.matches.length) return;
  S.mi = (S.mi + dir + S.matches.length) % S.matches.length;
  $('#qn').textContent = `${S.mi + 1}/${S.matches.length}`;
  select(S.matches[S.mi], 'center');
}

// ------------------------------------------------------------------ loading

async function load(first) {
  if (S.loading) return;
  S.loading = true;
  try {
    const vp = $('#vp'), ai = Math.floor(vp.scrollTop / ROW), anchor = S.commits[ai] && S.commits[ai].h, off = vp.scrollTop - ai * ROW;
    const n = Math.max(PAGE, S.commits.filter(c => !c.wip).length);
    const [st, refs, log, stashes] = await Promise.all([api('/api/state'), api('/api/refs'), api('/api/log?limit=' + n), api('/api/stashes')]);
    S.stashes = stashes;
    if ((st.api || 1) !== API && !S.warnedApi) {
      // page files were updated but the server process wasn't: restart it (desktop) or say so
      S.warnedApi = true;
      let restarted = false;
      try { restarted = DESKTOP && window.gitGraph.restartServer && await window.gitGraph.restartServer(); }
      catch { /* app's main process is older than its preload: only a full app restart helps */ }
      if (restarted) return;
      showModal('Restart needed', DESKTOP
        ? 'evolve-graph was updated while it was running.\n\nClose this window and open evolve-graph again (or View → Restart App).'
        : OUTDATED);
    }
    if (S.state && st.path !== S.state.path) { first = true; S.sel = null; S.detail = null; } // server now serves another repo
    S.state = st; S.fp = st.fp; S.devfp = st.dev; S.refs = refs; S.hasMore = log.hasMore;
    setOffline(false);
    try { localStorage.setItem('gg:lastRepo', st.path); } catch { /* storage unavailable */ }
    let cs = log.commits;
    if (st.dirty) cs = [{ h: 'WIP', p: st.head ? [st.head] : [], wip: true, s: '', an: '', ae: '', t: Date.now() / 1000, refs: [] }, ...cs];
    setCommits(cs);
    renderHeader();
    renderSidebar();
    renderActions();
    ciWatch(S.refs, S.commits); // GitHub checks for the newest commits and the branch tips
    if (DESKTOP && window.gitGraph.report) window.gitGraph.report({ branch: st.branch, op: st.op }); // tab bar
    loadPrs(); // badges: only asks GitHub when the branches changed or a minute passed
    jiraRefresh();
    sentryRefresh(); // the project's unresolved issues: at most once a minute
    if (first) {
      const hi = S.idx.get(st.dirty ? 'WIP' : st.head);
      render();
      if (hi != null) select(hi, 'center', S.pinned); // the floating drawer waits for a click
    } else {
      // keep the same commit at the top of the view
      if (anchor && S.idx.has(anchor)) vp.scrollTop = S.idx.get(anchor) * ROW + off;
      if (S.sel && !S.idx.has(S.sel)) {
        S.sel = null; S.detail = null; closeDiff();
        if (isConflictOpen()) closeConflict();
        setDetailEmpty('Select a commit');
        if (!S.pinned) closeDrawer();
      } else if (S.sel === 'WIP') showDetail('WIP');
      render();
    }
  } catch (e) {
    if (e instanceof TypeError) setOffline(true); // fetch itself failed: server not reachable
    else toast(e.message);
  } finally { S.loading = false; }
}

// Shown when the server is down (e.g. the installed app was opened before starting it).
function setOffline(on) {
  if (S.offline === on) return;
  S.offline = on;
  $('#offline').hidden = !on;
  if (on && DESKTOP) {
    // the desktop shell manages the server; this only shows during a --dev restart
    $('#offtitle').textContent = 'Reconnecting to evolve-graph server…';
    $('#offhelp').hidden = true;
  } else if (on) {
    let repo = '~/your-repo';
    try { repo = localStorage.getItem('gg:lastRepo') || repo; } catch { /* storage unavailable */ }
    const port = location.port && location.port !== '7777' ? ' --port ' + location.port : '';
    $('#offcmd').textContent = `evolve-graph ${repo} --no-open${port}`;
  }
}
async function loadMore(force) {
  if ((S.loading && !force) || !S.hasMore) return;
  S.loading = true;
  try {
    const have = S.commits.filter(c => !c.wip).length;
    const log = await api(`/api/log?limit=${PAGE}&skip=${have}`);
    const seen = new Set(S.commits.map(c => c.h));
    S.hasMore = log.hasMore;
    setCommits(S.commits.concat(log.commits.filter(c => !seen.has(c.h))));
    renderSidebar();
    render();
  } catch (e) { toast(e.message); } finally { S.loading = false; }
}

// ------------------------------------------------------------------ events

$('#vp').addEventListener('scroll', schedule);
addEventListener('resize', schedule);
$('#rows').addEventListener('contextmenu', e => {
  const row = e.target.closest('.row[data-i]'), c = row && S.commits[+row.dataset.i];
  if (!c || c.wip) return;
  e.preventDefault();
  const ro = S.state && S.state.readOnly;
  showMenu(e.clientX, e.clientY, [
    ...(ro ? [] : [{ label: 'Create branch here…', action: () => doCreateBranch(c.h, `${c.h.slice(0, 7)} "${c.s.slice(0, 50)}"`) }, { sep: true }]),
    { label: 'Copy commit hash', action: () => copyText(c.h) },
    { label: 'Copy commit message', action: () => copyText(c.s) },
  ]);
});
$('#rows').addEventListener('click', e => {
  if (e.target.id === 'more') return loadMore();
  const r = e.target.closest('.row[data-i]');
  if (r) select(+r.dataset.i);
});
$('#detail').addEventListener('click', e => {
  const d = S.detail, files = d && d.files;
  const act = e.target.closest('[data-dact]');
  if (act) {
    const a = act.dataset.dact;
    return a === 'close' ? closeDrawer() : a === 'pin' ? setPinned(!S.pinned) : setFileTree(!S.fileTree);
  }
  const dir = e.target.closest('.trow');
  if (dir) {
    const k = dir.dataset.dir, li = dir.parentElement;
    S.shut.has(k) ? S.shut.delete(k) : S.shut.add(k);
    li.classList.toggle('shut', S.shut.has(k));
    return;
  }
  const sd = e.target.closest('[data-side]');
  if (sd) return doResolveSide(files[+sd.dataset.ci].path, sd.dataset.side);
  const dc = e.target.closest('[data-discard]');
  if (dc) return doDiscard([files[+dc.dataset.discard].path]);
  const wt = e.target.closest('[data-wip]');
  if (wt) return wt.dataset.wip === 'stash' ? doStash() : doDiscard(null);
  const st = e.target.closest('[data-stage],[data-unstage]');
  if (st) {
    const un = 'unstage' in st.dataset, f = files[+(un ? st.dataset.unstage : st.dataset.stage)];
    return doStage({ paths: f.old ? [f.path, f.old] : [f.path] }, un);
  }
  const op = e.target.closest('[data-op]');
  if (op) return op.dataset.op === 'continue' ? doContinue() : doAbort(d.op);
  const all = e.target.closest('[data-all]');
  if (all) return doStage({ all: true }, all.dataset.all === 'staged');
  if (e.target.closest('#cgo')) return doCommit();
  const li = e.target.closest('li[data-f]');
  if (li) return openDiff(+li.dataset.f);
  const a = e.target.closest('[data-h]');
  if (a) { e.preventDefault(); return jump(a.dataset.h); }
  const cp = e.target.closest('[data-copy]');
  if (cp) navigator.clipboard.writeText(cp.dataset.copy).then(() => toast('Copied'), () => toast('Copy failed'));
});
$('#detail').addEventListener('input', e => {
  if (e.target.id === 'csum') S.draft.summary = e.target.value;
  else if (e.target.id === 'cdesc') S.draft.desc = e.target.value;
  else return;
  updateCommitBox();
});
$('#detail').addEventListener('change', e => {
  if (e.target.id === 'camend') setAmend(e.target.checked);
  else if (e.target.id === 'cskip') setSkipHooks(e.target.checked);
});
$('#fetch').addEventListener('click', doFetch);
$('#pull').addEventListener('click', doPull);
$('#push').addEventListener('click', doPush);
$('#pullMode').addEventListener('click', e => { e.stopPropagation(); $('#pullMenu').hidden = !$('#pullMenu').hidden; });
$('#pullMenu').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  S.pullMode = b.dataset.mode;
  try { localStorage.setItem('gg:pullMode', S.pullMode); } catch { /* storage unavailable */ }
  $('#pullMenu').hidden = true;
  renderActions();
  doPull();
});
setInterval(autoFetchTick, 20000);
setInterval(() => { if (!document.hidden && S.state) renderActions(); }, 30000); // keeps "2m ago" current
document.addEventListener('click', e => {
  if (!e.target.closest('.split')) $('#pullMenu').hidden = true;
});
$('#cbody').addEventListener('click', e => {
  const blk = e.target.closest('.cblock');
  if (!blk || !CE.parsed) return;
  const k = +blk.dataset.k, block = CE.parsed.segs.filter(s => s.type === 'conflict')[k];
  const pick = e.target.closest('[data-pick]');
  if (pick) { CE.results[k] = choose(block, pick.dataset.pick); renderConflict(); return; }
  if (e.target.closest('[data-undo]')) { CE.results[k] = null; renderConflict(); }
});
$('#cbody').addEventListener('input', e => {
  const k = e.target.dataset && e.target.dataset.k;
  if (k !== undefined && e.target.matches('textarea')) { CE.results[+k] = e.target.value.split('\n'); updateConflictBar(); }
});
$('#cours').addEventListener('click', () => CE.path && doResolveSide(CE.path, 'ours'));
$('#ctheirs').addEventListener('click', () => CE.path && doResolveSide(CE.path, 'theirs'));
$('#csave').addEventListener('click', saveConflict);
$('#cclose').addEventListener('click', closeConflict);
$('#mclose').addEventListener('click', () => closeModal(true));
$('#mcancel').addEventListener('click', () => closeModal(false));
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(false); });
const sideStash = e => { const it = e.target.closest('.sb-item.stash'); return it && S.stashes[+it.dataset.stash]; };
$('#side').addEventListener('click', e => {
  const s = sideStash(e);
  if (s) return showStash(s);
  if (e.target.closest('[data-pr]')) return; // the PR badge is a link: it opens on GitHub
  const it = e.target.closest('.sb-item');
  if (!it) return;
  jump(it.dataset.t);
  if (it.dataset.kind === 'branch' || it.dataset.kind === 'remote') { // its panel; click again to close
    const k = `${it.dataset.kind}:${it.dataset.name}`;
    S.sbPanel = S.sbPanel === k ? null : k;
    renderSidebar();
  }
});
const sideRef = e => { const it = e.target.closest('.sb-item'); return it && findRef(it.dataset.kind, it.dataset.name); };
$('#side').addEventListener('dblclick', e => {
  const s = sideStash(e);
  if (s) { if (!(S.state && S.state.readOnly)) doStashApply(s, false); return; }
  const r = sideRef(e);
  if (!r || (S.state && S.state.readOnly) || r.type === 'tag' || e.target.closest('[data-pr]')) return;
  const first = refActions(r)[0];
  if (!first.disabled) first.action();
});
$('#side').addEventListener('contextmenu', e => {
  const s = sideStash(e);
  if (s) { e.preventDefault(); if (!(S.state && S.state.readOnly)) showMenu(e.clientX, e.clientY, stashActions(s)); return; }
  const r = sideRef(e);
  if (!r || (S.state && S.state.readOnly)) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, refActions(r));
});
// ------------------------------------------------------------------ drag a branch onto another = merge

let drag = null; // the ref being dragged
function dropActions(src, dst) {
  const label = src.type === 'remote' ? src.name : src.short, op = S.state && S.state.op;
  if (dst.current) return [{ label: `Merge ${label} into ${dst.short}`, disabled: !!op, action: () => doMerge(src.type, src.name, 'default') }];
  return [{
    label: `Check out ${dst.short} and merge ${label} into it`, disabled: !!op,
    action: async () => {
      await doCheckout({ branch: dst.name });
      if (S.state.branch === dst.name) doMerge(src.type, src.name, 'default'); // failsafes + confirm still apply
    },
  }];
}
const dropTarget = e => {
  const it = e.target.closest('.sb-item[data-kind="branch"]');
  return it && findRef('branch', it.dataset.name);
};
const clearDropMarks = () => document.querySelectorAll('.drop').forEach(el => el.classList.remove('drop'));
function endDrag() {
  drag = null;
  clearDropMarks();
  document.querySelectorAll('.sb-item.dragging').forEach(el => el.classList.remove('dragging'));
  if (S.sidebarPending) { S.sidebarPending = false; renderSidebar(); }
}
$('#side').addEventListener('dragstart', e => {
  const r = sideRef(e);
  if (!r || r.type === 'tag' || (S.state && S.state.readOnly) || S.busy) return e.preventDefault();
  drag = r;
  hideMenu();
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', r.name);
  e.target.closest('.sb-item').classList.add('dragging');
});
$('#side').addEventListener('dragover', e => {
  const t = drag && dropTarget(e);
  if (!t || (drag.type === 'branch' && t.name === drag.name)) return; // not a target: no drop cursor
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const box = e.target.closest('.sb-item');
  if (!box.classList.contains('drop')) { clearDropMarks(); box.classList.add('drop'); }
});
$('#side').addEventListener('drop', e => {
  const src = drag, t = src && dropTarget(e);
  endDrag();
  if (!t || (src.type === 'branch' && t.name === src.name)) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, dropActions(src, t));
});
$('#side').addEventListener('dragleave', e => { if (!e.relatedTarget || !$('#side').contains(e.relatedTarget)) clearDropMarks(); });
document.addEventListener('dragend', endDrag);

document.addEventListener('mousedown', e => { if (!e.target.closest('#ctx')) hideMenu(); });
addEventListener('blur', hideMenu);
$('#vp').addEventListener('scroll', hideMenu);
$('#side').addEventListener('scroll', hideMenu);
$('#side').addEventListener('toggle', e => {
  const k = e.target.dataset && e.target.dataset.k;
  if (!k) return;
  e.target.open ? S.closed.delete(k) : S.closed.add(k);
  try { localStorage.setItem('gg:sbClosed', JSON.stringify([...S.closed])); } catch { /* storage unavailable */ }
}, true);
$('#side').addEventListener('input', e => { if (e.target.id === 'sbq') { S.sbq = e.target.value; renderSidebar(); } });
let qt = 0;
$('#q').addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(() => doSearch(), 150); });
$('#dclose').addEventListener('click', closeDiff);

// Code size in the diff view: Ctrl + wheel (or a pinch) over the code, Ctrl+= / Ctrl+- / Ctrl+0
// while a diff is open (the page takes the key first, so the View menu's whole-window zoom stays
// for everything else), and the bar's − 100% + buttons. Remembered.
const DZ = { def: 13, min: 9, max: 26, px: 13, acc: 0 };
try { DZ.px = Math.min(DZ.max, Math.max(DZ.min, +localStorage.getItem('gg:codeSize') || DZ.def)); } catch { /* storage unavailable */ }
function setCodeSize(px) {
  px = Math.min(DZ.max, Math.max(DZ.min, Math.round(px)));
  const body = $('#dbody'), at = body.scrollHeight ? body.scrollTop / body.scrollHeight : 0, left = body.scrollLeft / (body.scrollWidth || 1);
  DZ.px = px;
  document.body.style.setProperty('--dfs', px + 'px');
  $('#dzval').textContent = Math.round(px / DZ.def * 100) + '%';
  $('#dzout').disabled = px <= DZ.min;
  $('#dzin').disabled = px >= DZ.max;
  body.scrollTop = at * body.scrollHeight; // the same code stays in view
  body.scrollLeft = left * body.scrollWidth;
  try { px === DZ.def ? localStorage.removeItem('gg:codeSize') : localStorage.setItem('gg:codeSize', String(px)); } catch { /* storage unavailable */ }
}
const zoomCode = dir => setCodeSize(dir ? DZ.px + dir : DZ.def);
function codeZoomKey(e) {
  if ($('#diff').hidden || !(e.ctrlKey || e.metaKey) || e.altKey) return false;
  const dir = e.key === '=' || e.key === '+' ? 1 : e.key === '-' || e.key === '_' ? -1 : e.key === '0' ? 0 : null;
  if (dir === null) return false;
  e.preventDefault();
  zoomCode(dir);
  return true;
}
$('#dbody').addEventListener('wheel', e => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault(); // not the window's zoom
  DZ.acc += e.deltaMode ? e.deltaY * 40 : e.deltaY;
  if (Math.abs(DZ.acc) < 40) return; // a trackpad sends many small steps
  zoomCode(DZ.acc < 0 ? 1 : -1);
  DZ.acc = 0;
}, { passive: false });
$('#dzin').addEventListener('click', () => zoomCode(1));
$('#dzout').addEventListener('click', () => zoomCode(-1));
$('#dzval').addEventListener('click', () => zoomCode(0));
setCodeSize(DZ.px);
// drag an edge to resize: set(x) while dragging, done() once released
function grip(el, cls, set, done) {
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing', cls);
    const move = ev => set(ev.clientX);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('lostpointercapture', up);
      document.body.classList.remove('resizing', cls);
      done();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', up);
  });
}
// drawer: its left edge; sidebar: its right edge. Double-click resets.
grip($('#dgrip'), 'resizing-drawer', x => setDrawerWidth(innerWidth - x), () => S.dw && setDrawerWidth(S.dw, true));
$('#dgrip').addEventListener('dblclick', () => setDrawerWidth(460, true));
grip($('#sgrip'), 'resizing-side', x => setSideWidth(x), () => setSideWidth(S.sw, true));
$('#sgrip').addEventListener('dblclick', () => setSideWidth(0, true));
document.addEventListener('keydown', e => {
  const inp = e.target.matches && e.target.matches('input,textarea');
  const msg = e.target.id === 'csum' || e.target.id === 'cdesc';
  if (!$('#modal').hidden) {
    // Enter = the focused button (OK/Close by default) or submit from the text box, Esc = cancel
    if (e.key === 'Escape') { e.preventDefault(); closeModal(false); }
    else if (e.key === 'Enter' && e.target.id === 'minput') { e.preventDefault(); closeModal(true); }
    return;
  }
  if (codeZoomKey(e)) return;
  if (prKey(e)) return;
  if (msg && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doCommit(); return; }
  if (msg && e.key === 'Enter' && e.target.id === 'csum') { e.preventDefault(); $('#cdesc').focus(); return; }
  if (e.key === 'Escape') {
    if (!$('#ctx').hidden) { hideMenu(); return; }
    if (S.sbPanel) { closeBranchPanel(); return; }
    if (isConflictOpen()) { if (inp) e.target.blur(); else closeConflict(); return; } // Esc in a text box only leaves it
    if (!$('#pullMenu').hidden) { $('#pullMenu').hidden = true; return; }
    if (!$('#diff').hidden) return closeDiff();
    if (msg) { e.target.blur(); return; } // never wipe a commit message
    if (e.target.id === 'q' || e.target.id === 'sbq') {
      e.target.value = '';
      if (e.target.id === 'q') doSearch(); else { S.sbq = ''; renderSidebar(); }
      e.target.blur();
      return;
    }
    if (!inp) closeDrawer();
    return;
  }
  if (inp) {
    if (e.target.id === 'q' && e.key === 'Enter') { e.preventDefault(); nextMatch(e.shiftKey ? -1 : 1); }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#q').focus(); return; }
  if (e.key === 'r') { load(); return; }
  if (e.key === 'Enter' && e.target.closest && !e.target.closest('button,a,summary')) { if (S.sel) openDrawer(); return; }
  const dn = e.key === 'ArrowDown' || e.key === 'j', up = e.key === 'ArrowUp' || e.key === 'k';
  if (dn || up) {
    e.preventDefault();
    const cur = S.sel != null && S.idx.has(S.sel) ? S.idx.get(S.sel) : -1;
    select(Math.min(S.commits.length - 1, Math.max(0, cur + (dn ? 1 : -1))), true, false); // drawer stays as it is
  }
});

// Auto refresh when the repo changes (commit, checkout, fetch, status change).
// In --dev mode also reload the page when files in web/ change.
async function poll() {
  if (document.hidden || S.loading) return;
  if (S.offline || !S.state) return load(!S.state);
  try {
    const st = await api('/api/state');
    if (st.dev && S.devfp && st.dev !== S.devfp) return location.reload();
    if (st.fp !== S.fp) load();
  } catch (e) { if (e instanceof TypeError) setOffline(true); }
}
setInterval(poll, 1500);
addEventListener('focus', poll);

// ------------------------------------------------------------------ installable app (PWA)

if (DESKTOP) {
  // The Electron shell owns the server (random port per window), so no service worker / install.
  if (window.gitGraph.home) {
    $('#home').hidden = false;
    $('#home').addEventListener('click', () => window.gitGraph.home());
  }
  initOpenIn({ S, $, showMenu }); // Open in VS Code / terminal / Explorer
} else if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
let installPrompt = null;
addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); // show our own button instead of the browser's mini-infobar
  installPrompt = e;
  $('#install').hidden = false;
});
$('#install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('#install').hidden = true;
});
addEventListener('appinstalled', () => { $('#install').hidden = true; toast('Installed. Find evolve-graph in your Start menu.'); });

// Something else in the drawer (the Jira ticket): no commit selected meanwhile.
function showPanel(html) {
  S.dtok++; S.sel = null; S.detail = null;
  closeDiff();
  if (isConflictOpen()) closeConflict();
  $('#detail').innerHTML = html;
  $('#detail').scrollTop = 0;
  openDrawer();
  render();
}
initJira({ S, $, esc, toast, showMenu, rel, avatar, showPanel, updateCommitBox, drawerBtns });
initSentry({ $, esc, toast, rel, showPanel, drawerBtns });

if (S.dw) setDrawerWidth(S.dw);
if (S.sw) setSideWidth(S.sw);
setDetailEmpty('Select a commit');
applyDrawer();
ciInit({ commitAt: i => S.commits[i], detail: () => S.detail });
load(true).then(autoFetchTick); // right after opening, if the last fetch is old (shows the fetch bar)
