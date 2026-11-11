// Home: one card per repository with its git status, read by one-shot `server.py --status` runs.
const api = window.homeApi;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SIDE = { wsl: 'WSL', windows: 'WIN' };

let repos = [];                 // [{path, title, side}] in Home order
const status = new Map();       // path -> latest status
const fetchingPaths = new Set();
let loading = false, fetching = false, dragPath = null;

function rel(t) {
  if (!t) return 'never';
  const s = Date.now() / 1000 - t;
  for (const [k, n] of [[31536000, 'y'], [2592000, 'mo'], [604800, 'w'], [86400, 'd'], [3600, 'h'], [60, 'm']]) if (s >= k) return Math.floor(s / k) + n + ' ago';
  return 'just now';
}
function toast(m) {
  const t = $('toast');
  t.textContent = m;
  t.style.display = 'block';
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.style.display = 'none'; }, 4000);
}

async function refresh() {
  if (loading) return;
  loading = true;
  try {
    repos = await api.list();
    render();
    for (const s of await api.status()) status.set(s.path, s);
  } finally {
    loading = false;
    render();
  }
}

function cardHtml(r) {
  const s = status.get(r.path), wait = !s;
  const cls = ['card', wait ? 'loading' : '', s && !s.ok ? 'bad' : '', s && s.ok && (s.op || s.conflicts) ? 'attn' : ''].filter(Boolean).join(' ');
  let body;
  if (wait) {
    body = '<div class="skel" style="width:55%"></div><div class="skel" style="width:75%"></div><div class="skel" style="width:40%"></div>';
  } else if (!s.ok) {
    body = `<div class="row bad">⚠ ${esc(s.error)}</div><div class="last">Remove it from Home with ⋯, or fix the path.</div>`;
  } else {
    const track = s.gone ? '<span class="chip warn" title="The upstream branch was deleted on the remote">upstream deleted</span>'
      : !s.upstream && s.branch ? '<span class="chip mut">no upstream</span>'
        : (s.behind ? `<span class="chip warn" title="${s.behind} commits to pull">↓${s.behind}</span>` : '')
          + (s.ahead ? `<span class="chip ok" title="${s.ahead} commits to push">↑${s.ahead}</span>` : '')
          + (!s.behind && !s.ahead ? '<span class="chip mut">up to date</span>' : '');
    const work = (s.op ? `<span class="chip warn">⚠ ${esc(s.op)} in progress</span>` : '')
      + (s.conflicts ? `<span class="chip bad">${s.conflicts} conflict${s.conflicts == 1 ? '' : 's'}</span>` : '')
      + (s.dirty ? `<span class="chip">✎ ${s.dirty} changed file${s.dirty == 1 ? '' : 's'}</span>` : '<span class="chip ok">✓ clean</span>')
      + (s.stashes ? `<span class="chip mut">${s.stashes} stash${s.stashes == 1 ? '' : 'es'}</span>` : '');
    const branch = s.branch || (s.head ? 'detached @ ' + s.head.slice(0, 7) : 'no commits');
    body = `<div class="row"><span class="branch" title="${esc(branch)}">⑂ ${esc(branch)}</span>${track}</div>`
      + `<div class="row">${work}</div>`
      + (s.last ? `<div class="last" title="${esc(s.last.subject)} · ${esc(s.last.author)}">Last commit: <b>${esc(s.last.subject)}</b> · ${rel(s.last.t)}</div>` : '');
  }
  const f = fetchingPaths.has(r.path);
  const foot = `<div class="foot">${f ? '<span class="spin"></span>Fetching…' : `Fetched ${s && s.ok ? rel(s.lastFetch) : '—'}`}`
    + (s && s.fetchError ? ` · <span class="bad" title="${esc(s.fetchError)}">fetch failed</span>` : '') + '</div>';
  return `<div class="${cls}" tabindex="0" draggable="true" data-path="${esc(r.path)}" title="Click to open · middle-click: new window">`
    + `<div class="top"><span class="name">${esc(r.title)}</span>${SIDE[r.side] ? `<span class="side" title="git runs ${r.side === 'wsl' ? 'in WSL' : 'on Windows'}">${SIDE[r.side]}</span>` : ''}`
    + '<button class="more" data-more title="More">⋯</button></div>'
    + `<div class="path" title="${esc(r.path)}"><bdi>${esc(r.path)}</bdi></div>${body}${foot}</div>`;
}

function render() {
  const q = $('filter').value.trim().toLowerCase();
  const shown = repos.filter(r => !q || r.title.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)
    || ((status.get(r.path) || {}).branch || '').toLowerCase().includes(q));
  $('grid').innerHTML = shown.map(cardHtml).join('');
  $('empty').hidden = repos.length > 0;
  $('count').textContent = repos.length ? `${q ? shown.length + ' of ' : ''}${repos.length}` : '';
  $('fetchAll').disabled = fetching || !repos.length;
  $('fetchLabel').textContent = fetching ? `Fetching… ${repos.length - fetchingPaths.size}/${repos.length}` : 'Fetch all';
}

async function fetchAll() {
  if (fetching || !repos.length) return;
  fetching = true;
  repos.forEach(r => fetchingPaths.add(r.path));
  render();
  try { await api.fetchAll(); } finally {
    fetching = false;
    fetchingPaths.clear();
    render();
    const failed = repos.filter(r => (status.get(r.path) || {}).fetchError).length;
    toast(failed ? `Fetched ${repos.length - failed} of ${repos.length} (${failed} failed: hover "fetch failed" for why)` : `Fetched all ${repos.length} repositories`);
  }
}
api.onUpdate(s => { status.set(s.path, s); fetchingPaths.delete(s.path); render(); });

async function add() {
  const r = await api.add();
  if (r) { await refresh(); toast(`Added ${r.title}`); }
}

// ------------------------------------------------------------------ card actions

const cardPath = e => { const c = e.target.closest('.card'); return c ? c.dataset.path : null; };
function showMenu(x, y, p) {
  const m = $('menu');
  m.innerHTML = '<button data-a="open">Open</button><button data-a="window">Open in new window</button>'
    + '<button data-a="reveal">Show in Explorer</button><hr><button data-a="remove" class="danger">Remove from Home (files stay)</button>';
  m.hidden = false;
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 6) + 'px';
  m.style.top = Math.min(y, innerHeight - m.offsetHeight - 6) + 'px';
  m.onclick = async e => {
    const a = e.target.closest('[data-a]');
    if (!a) return;
    m.hidden = true;
    if (a.dataset.a === 'open') api.open(p);
    else if (a.dataset.a === 'window') api.openWindow(p);
    else if (a.dataset.a === 'reveal') api.reveal(p);
    else if (a.dataset.a === 'remove') { await api.remove(p); status.delete(p); await refresh(); }
  };
}
$('grid').addEventListener('click', e => {
  const p = cardPath(e);
  if (!p) return;
  if (e.target.closest('[data-more]')) { const b = e.target.getBoundingClientRect(); showMenu(b.left, b.bottom + 4, p); return; }
  api.open(p);
});
$('grid').addEventListener('auxclick', e => { const p = cardPath(e); if (p && e.button === 1) api.openWindow(p); });
$('grid').addEventListener('contextmenu', e => { const p = cardPath(e); if (p) { e.preventDefault(); showMenu(e.clientX, e.clientY, p); } });
$('grid').addEventListener('keydown', e => { const p = cardPath(e); if (p && e.key === 'Enter') api.open(p); });
document.addEventListener('mousedown', e => { if (!e.target.closest('#menu') && !e.target.closest('[data-more]')) $('menu').hidden = true; });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('menu').hidden = true; if (document.activeElement === $('filter')) { $('filter').value = ''; render(); } }
  if (e.key === '/' && document.activeElement !== $('filter')) { e.preventDefault(); $('filter').focus(); }
});

// drag cards to reorder Home
$('grid').addEventListener('dragstart', e => { dragPath = cardPath(e); e.dataTransfer.effectAllowed = 'move'; e.target.closest('.card').classList.add('dragging'); });
$('grid').addEventListener('dragover', e => {
  const c = e.target.closest('.card');
  if (!dragPath || !c || c.dataset.path === dragPath) return;
  e.preventDefault();
  document.querySelectorAll('.card.drop').forEach(x => x.classList.remove('drop'));
  c.classList.add('drop');
});
$('grid').addEventListener('drop', async e => {
  const c = e.target.closest('.card');
  if (!dragPath || !c) return;
  e.preventDefault();
  const to = repos.findIndex(r => r.path === c.dataset.path);
  await api.move(dragPath, to);
  dragPath = null;
  repos = await api.list();
  render();
});
$('grid').addEventListener('dragend', () => { dragPath = null; document.querySelectorAll('.card.drop,.card.dragging').forEach(x => x.classList.remove('drop', 'dragging')); });

$('filter').addEventListener('input', render);
$('fetchAll').addEventListener('click', fetchAll);
$('add').addEventListener('click', add);
$('add2').addEventListener('click', add);
api.onRefresh(refresh);
// keep the cards current while Home is the thing being looked at
setInterval(() => { if (document.hasFocus() && !fetching) refresh(); }, 60000);
refresh();
