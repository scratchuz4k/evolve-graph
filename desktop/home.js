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
  if (e.key === 'Escape') {
    if (!$('dlg').hidden) { closeDialog(); return; }
    $('menu').hidden = true;
    if (document.activeElement === $('filter')) { $('filter').value = ''; render(); }
  }
  if (e.key === '/' && $('dlg').hidden && document.activeElement !== $('filter')) { e.preventDefault(); $('filter').focus(); }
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

// ------------------------------------------------------------------ dialogs

let dlgLocked = false; // a clone is running: the dialog stays open
function openDialog(html) {
  $('dlg').querySelector('.dbox').innerHTML = html;
  $('dlg').hidden = false;
}
function closeDialog() {
  if (dlgLocked) return;
  CL = null;
  $('dlg').hidden = true;
  $('dlg').querySelector('.dbox').innerHTML = '';
}
$('dlg').addEventListener('mousedown', e => { if (e.target.id === 'dlg') closeDialog(); });
$('dlg').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeDialog(); });

// ------------------------------------------------------------------ integrations

async function openIntegrations(then) {
  renderIntegrations(await api.integrations(), '', then);
}
function renderIntegrations(st, error, then) {
  const g = st.github;
  openDialog(`<div class="dhead"><h3>Integrations</h3><button class="dx" data-close title="Close">×</button></div><div class="dbody">`
    + `<div class="icard"><div class="ihead"><b>GitHub</b><span class="badge${g.connected ? ' on' : ''}">${g.connected ? 'Connected' : 'Not connected'}</span><span class="sp"></span>`
    + (g.connected ? '<button class="btn" id="ghOff">Disconnect</button>' : '') + '</div>'
    + (g.connected
      ? `<div>Signed in as <b>${esc(g.name)}</b> <span class="mut">@${esc(g.login)}</span>. Used to list your repositories in Clone and to clone private ones.</div>`
      : '<div class="help">Paste a personal access token: a <a href="https://github.com/settings/tokens/new?scopes=repo&description=git-graph" target="_blank">classic token with the <b>repo</b> scope</a>, '
        + 'or a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank">fine-grained token</a> with Contents: Read and Metadata: Read. '
        + 'For organization repositories that use SSO, click <b>Configure SSO → Authorize</b> next to the token on GitHub.</div>'
        + '<div class="irow"><input id="ghTok" type="password" placeholder="ghp_… or github_pat_…" autocomplete="off" spellcheck="false"><button class="btn primary" id="ghOn">Connect</button></div>'
        + (st.encryption ? '' : '<div class="err">Windows encryption isn\'t available here, so a token can\'t be saved.</div>')
        + `<div class="err" id="ghErr">${esc(error)}</div>`)
    + '<div class="help">The token is stored encrypted by Windows for your user account and is only used by git-graph itself; it is never shown again.</div></div>'
    + '<div class="icard off"><div class="ihead"><b>Jira</b><span class="badge">Coming later</span></div><div class="help">Your assigned issues on Home, and branches named after an issue.</div></div>'
    + '</div>');
  const tok = $('ghTok');
  if (tok) {
    tok.focus();
    const connect = async () => {
      const b = $('ghOn');
      b.disabled = true;
      b.textContent = 'Checking…';
      const r = await api.githubConnect(tok.value);
      tok.value = '';
      if (!r || !r.ok) return renderIntegrations(await api.integrations(), (r && r.error) || 'Could not connect.', then);
      toast(`GitHub connected as @${r.status.github.login}`);
      if (then) { closeDialog(); then(); } else renderIntegrations(r.status, '', then);
    };
    $('ghOn').addEventListener('click', connect);
    tok.addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
  }
  const off = $('ghOff');
  if (off) off.addEventListener('click', async () => { renderIntegrations(await api.githubDisconnect(), '', then); toast('GitHub disconnected; the token was deleted'); });
}

// ------------------------------------------------------------------ clone

let CL = null;
const repoName = url => (url.trim().replace(/\/+$/, '').split(/[/:]/).pop() || '').replace(/\.git$/, '').replace(/[^\w.-]/g, '-');

async function openClone() {
  const [st, def] = await Promise.all([api.integrations(), api.cloneDefaults()]);
  CL = { connected: st.github.connected, login: st.github.login, mode: st.github.connected ? 'github' : 'url', repos: null, reposError: '',
    sel: null, url: '', name: '', nameEdited: false, parent: def.parent, open: true, busy: false, error: '' };
  renderClone();
  if (CL.connected) loadRepos(false);
}
async function loadRepos(fresh) {
  CL.repos = null;
  CL.reposError = '';
  renderList();
  const r = await api.githubRepos(fresh);
  if (!CL) return;
  if (r && r.ok) CL.repos = r.repos; else CL.reposError = (r && r.error) || 'Could not load repositories.';
  renderList();
}
function renderClone() {
  const c = CL;
  const github = !c.connected
    ? '<div class="icard"><div>Connect GitHub to pick from your repositories, or use a URL.</div><div><button class="btn primary" id="clConnect">Connect GitHub…</button></div></div>'
    : '<div class="irow"><input id="clFilter" placeholder="Search your repositories" autocomplete="off" spellcheck="false"><button class="btn" id="clReload" title="Reload the list">↻</button></div>'
      + '<div class="rlist" id="rlist"></div>'
      + `<div class="help">Signed in as @${esc(c.login)}. Organization repositories missing? Authorize the token for the organization's SSO on GitHub.</div>`;
  openDialog('<div class="dhead"><h3>Clone a repository</h3><button class="dx" data-close title="Close">×</button></div><div class="dbody">'
    + `<div class="seg"><button data-mode="github" class="${c.mode === 'github' ? 'on' : ''}">GitHub</button><button data-mode="url" class="${c.mode === 'url' ? 'on' : ''}">URL</button></div>`
    + (c.mode === 'github' ? github
      : '<div class="field"><label for="clUrl">Repository URL</label><input id="clUrl" placeholder="https://github.com/owner/repo.git  or  git@github.com:owner/repo.git" autocomplete="off" spellcheck="false"></div>')
    + '<div class="field"><label for="clName">Folder name</label><input id="clName" autocomplete="off" spellcheck="false"></div>'
    + `<div class="field"><label>Clone into</label><div class="dest"><code id="clDest" title="${esc(c.parent)}"><bdi>${esc(c.parent)}</bdi></code><button class="btn" id="clPick">Change…</button></div></div>`
    + '<div class="progress" id="clProg"></div><div class="err" id="clErr"></div></div>'
    + '<div class="dfoot"><label class="chk"><input type="checkbox" id="clOpen" checked> Open after cloning</label><span class="sp"></span>'
    + '<button class="btn" data-close>Cancel</button><button class="btn primary" id="clGo">Clone</button></div>');
  const url = $('clUrl');
  if (url) { url.value = c.url; url.focus(); url.addEventListener('input', () => { c.url = url.value; if (!c.nameEdited) { c.name = repoName(c.url); $('clName').value = c.name; } updateClone(); }); }
  $('clName').value = c.name;
  $('clName').addEventListener('input', e => { c.name = e.target.value; c.nameEdited = true; updateClone(); });
  $('clOpen').checked = c.open;
  $('clOpen').addEventListener('change', e => { c.open = e.target.checked; });
  if ($('clFilter')) { $('clFilter').addEventListener('input', renderList); $('clFilter').focus(); $('clReload').addEventListener('click', () => loadRepos(true)); }
  if ($('clConnect')) $('clConnect').addEventListener('click', () => openIntegrations(openClone));
  renderList();
  updateClone();
}
function renderList() {
  const box = $('rlist');
  if (!box || !CL) return;
  if (CL.reposError) { box.innerHTML = `<div class="ritem"><span class="err">${esc(CL.reposError)}</span></div>`; return; }
  if (!CL.repos) { box.innerHTML = '<div class="ritem"><span class="mut">Loading your repositories…</span></div>'; return; }
  const q = ($('clFilter') ? $('clFilter').value : '').trim().toLowerCase();
  const list = CL.repos.filter(r => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)).slice(0, 300);
  box.innerHTML = list.map(r => `<div class="ritem${CL.sel && CL.sel.fullName === r.fullName ? ' sel' : ''}" data-full="${esc(r.fullName)}">`
    + `<div class="rn">${esc(r.fullName)}${r.private ? '<span class="tag">private</span>' : ''}${r.fork ? '<span class="tag">fork</span>' : ''}${r.archived ? '<span class="tag">archived</span>' : ''}</div>`
    + `<div class="rd">${esc(r.description || 'No description')} · pushed ${rel(Date.parse(r.pushedAt) / 1000)}</div></div>`).join('')
    || '<div class="ritem"><span class="mut">No repositories match.</span></div>';
}
function updateClone() {
  if (!CL || !$('clGo')) return;
  $('clGo').disabled = CL.busy || !CL.url.trim() || !CL.name.trim() || !CL.parent;
  $('clGo').textContent = CL.busy ? 'Cloning…' : 'Clone';
  for (const id of ['clUrl', 'clName', 'clFilter', 'clPick', 'clReload', 'clOpen']) if ($(id)) $(id).disabled = CL.busy;
  document.querySelectorAll('.dbox [data-close], .seg button').forEach(b => { b.disabled = CL.busy; });
}
async function runClone() {
  const c = CL;
  if (!c || c.busy) return;
  c.busy = dlgLocked = true;
  $('clErr').textContent = '';
  $('clProg').textContent = 'Starting…';
  updateClone();
  const r = await api.clone({ url: c.url, parent: c.parent, name: c.name.trim() });
  c.busy = dlgLocked = false;
  if (!r || !r.ok) {
    $('clProg').textContent = '';
    $('clErr').textContent = (r && r.error) || 'Clone failed.';
    return updateClone();
  }
  closeDialog();
  CL = null;
  toast(`Cloned ${c.name}`);
  await refresh();
  if (c.open) api.open(r.path);
}
api.onCloneProgress(text => { if ($('clProg')) $('clProg').textContent = text; });
$('dlg').addEventListener('click', async e => {
  if (!CL) return;
  const mode = e.target.closest('.seg [data-mode]');
  if (mode && !CL.busy) { CL.mode = mode.dataset.mode; CL.sel = null; CL.url = ''; if (!CL.nameEdited) CL.name = ''; renderClone(); return; }
  const item = e.target.closest('.ritem[data-full]');
  if (item && !CL.busy) {
    CL.sel = CL.repos.find(r => r.fullName === item.dataset.full);
    CL.url = CL.sel.cloneUrl;
    if (!CL.nameEdited) { CL.name = CL.sel.name; $('clName').value = CL.name; }
    renderList();
    updateClone();
    return;
  }
  if (e.target.closest('#clPick') && !CL.busy) {
    const p = await api.clonePickParent(CL.parent);
    if (p) { CL.parent = p; $('clDest').title = p; $('clDest').innerHTML = `<bdi>${esc(p)}</bdi>`; updateClone(); }
    return;
  }
  if (e.target.closest('#clGo')) runClone();
});
$('dlg').addEventListener('dblclick', e => { if (CL && e.target.closest('.ritem[data-full]') && !$('clGo').disabled) runClone(); });

$('cloneBtn').addEventListener('click', openClone);
$('intBtn').addEventListener('click', () => openIntegrations());
$('filter').addEventListener('input', render);
$('fetchAll').addEventListener('click', fetchAll);
$('add').addEventListener('click', add);
$('add2').addEventListener('click', add);
api.onRefresh(refresh);
// keep the cards current while Home is the thing being looked at
setInterval(() => { if (document.hasFocus() && !fetching) refresh(); }, 60000);
refresh();
