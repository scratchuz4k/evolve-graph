// Home: one card per repository with its git status, read by one-shot `server.py --status` runs.
const api = window.homeApi;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SIDE = { wsl: 'WSL', windows: 'WIN' };

let repos = [];                 // [{path, title, side}] in Home order
const status = new Map();       // path -> latest status
let loading = false, dragPath = null;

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
  loadIssues(); // cached for a minute in main; ↻ reloads
  loadSentry(); // the same
  loadEnv();   // cached in main until Home's repositories change sides (or 10 minutes)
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
  // the details that don't need a line of their own go in the tooltip
  const tip = [r.path, s && s.ok && s.last ? `Last commit: ${s.last.subject} · ${s.last.author} · ${rel(s.last.t)}` : '',
    s && s.ok ? `Fetched ${rel(s.lastFetch)}` : '', 'Click to open · middle-click: new window'].filter(Boolean).join('\n');
  let body;
  if (wait) {
    body = '<div class="skel" style="width:60%"></div><div class="skel" style="width:35%"></div>';
  } else if (!s.ok) {
    body = `<div class="row bad" title="${esc(s.error)}">⚠ ${esc(s.error)}</div>`;
  } else {
    const branch = s.branch || (s.head ? 'detached @ ' + s.head.slice(0, 7) : 'no commits');
    const track = s.gone ? '<span class="chip warn" title="The upstream branch was deleted on the remote">upstream deleted</span>'
      : !s.upstream && s.branch ? '<span class="chip mut" title="Not pushed anywhere yet">no upstream</span>'
        : (s.behind ? `<span class="chip warn" title="${s.behind} commits to pull">↓${s.behind}</span>` : '')
          + (s.ahead ? `<span class="chip ok" title="${s.ahead} commits to push">↑${s.ahead}</span>` : '');
    const work = (s.op ? `<span class="chip warn">⚠ ${esc(s.op)}</span>` : '')
      + (s.conflicts ? `<span class="chip bad">${s.conflicts} conflict${s.conflicts == 1 ? '' : 's'}</span>` : '')
      + (s.dirty ? `<span class="chip" title="${s.dirty} changed file${s.dirty == 1 ? '' : 's'}">✎ ${s.dirty} changed</span>` : '<span class="chip ok" title="No changes">✓ clean</span>')
      + (s.stashes ? `<span class="chip mut" title="${s.stashes} stash${s.stashes == 1 ? '' : 'es'}">⧉ ${s.stashes}</span>` : '')
      + (s.fetchError ? `<span class="chip bad" title="${esc(s.fetchError)}">fetch failed</span>` : '');
    body = `<div class="row"><span class="branch" title="${esc(branch)}">⑂ ${esc(branch)}</span>${track}</div>`
      + `<div class="row">${work}${s.last ? `<span class="when">${rel(s.last.t)}</span>` : ''}</div>`;
  }
  return `<div class="${cls}" tabindex="0" draggable="true" data-path="${esc(r.path)}" title="${esc(tip)}">`
    + `<div class="top"><span class="name">${esc(r.title)}</span>${SIDE[r.side] ? `<span class="side" title="git runs ${r.side === 'wsl' ? 'in WSL' : 'on Windows'}">${SIDE[r.side]}</span>` : ''}`
    + `<button class="more" data-more title="More">⋯</button></div>${body}</div>`;
}

function render() {
  const q = $('filter').value.trim().toLowerCase();
  const shown = repos.filter(r => !q || r.title.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)
    || ((status.get(r.path) || {}).branch || '').toLowerCase().includes(q));
  $('grid').innerHTML = shown.map(cardHtml).join('');
  $('empty').hidden = repos.length > 0;
  $('count').textContent = repos.length ? `${q ? shown.length + ' of ' : ''}${repos.length}` : '';
  $('nRepos').textContent = repos.length || '';
  renderIssues(); // "⑂ checked out in" follows the repositories' branches
  renderGithub(); // "On Home" follows the repositories' remotes
}

async function add() {
  const r = await api.add();
  if (r) { await refresh(); toast(`Added ${r.title}`); }
}

// ------------------------------------------------------------------ card actions

const cardPath = e => { const c = e.target.closest('.card'); return c ? c.dataset.path : null; };
let editorName = 'VS Code'; // Open → Editor in the app menu
const readEditor = () => window.gitGraph.openInfo().then(r => { if (r) editorName = r.editor; }, () => {});
readEditor();
addEventListener('focus', readEditor);
function showMenu(x, y, p) {
  const m = $('menu');
  m.innerHTML = '<button data-a="open">Open</button><button data-a="window">Open in new window</button>'
    + `<hr><button data-a="editor">Open in ${esc(editorName)}</button><button data-a="terminal">Open in terminal</button>`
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
    else if (a.dataset.a === 'editor' || a.dataset.a === 'terminal') api.openIn(p, a.dataset.a); // problems show as a message box
    else if (a.dataset.a === 'remove') { await api.remove(p); status.delete(p); await refresh(); }
  };
}
/** A menu of {label, action, disabled, on, sep} items (Move to…). */
function listMenu(x, y, items) {
  const m = $('menu');
  m.innerHTML = items.map((it, i) => (it.sep ? '<hr>' : `<button data-i="${i}"${it.disabled ? ' disabled' : ''}${it.on ? ' class="on"' : ''}>${esc(it.label)}</button>`)).join('');
  m.hidden = false;
  m.style.left = Math.max(6, Math.min(x, innerWidth - m.offsetWidth - 6)) + 'px';
  m.style.top = Math.min(y, innerHeight - m.offsetHeight - 6) + 'px';
  m.onclick = e => {
    const b = e.target.closest('button[data-i]');
    if (!b || b.disabled) return;
    m.hidden = true;
    items[+b.dataset.i].action();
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
    if (!$('envPanel').hidden) { setEnvOpen(false); return; }
    $('menu').hidden = true;
    const a = document.activeElement;
    if (a && ['filter', 'ifilter', 'gfilter', 'sfilter'].includes(a.id)) { a.value = ''; a.dispatchEvent(new Event('input')); a.blur(); }
  }
  // "/" filters the view being shown
  const f = VIEW === 'jira' ? $('ifilter') : VIEW === 'github' ? $('gfilter') : VIEW === 'sentry' ? $('sfilter') : $('filter');
  if (e.key === '/' && $('dlg').hidden && !f.hidden && document.activeElement !== f) { e.preventDefault(); f.focus(); }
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
// One side drawer for Integrations, Clone and Start work. cls 'wide' for Integrations (tabs).
// Its left edge resizes it (double-click resets); the width is remembered per kind (normal / wide).
const drawerKey = () => { const c = $('dlg').querySelector('.dbox').classList; return 'gg:homeDrawerW:' + (c.contains('wide') ? 'wide' : c.contains('ticket') ? 'ticket' : 'normal'); };
function applyDrawerWidth(w, save) {
  const box = $('dlg').querySelector('.dbox');
  if (!w) { box.style.width = ''; } else {
    w = Math.round(Math.max(380, Math.min(w, innerWidth - 120)));
    box.style.width = w + 'px';
  }
  if (save) try { w ? localStorage.setItem(drawerKey(), String(w)) : localStorage.removeItem(drawerKey()); } catch { /* storage unavailable */ }
}
function openDialog(html, cls = '') {
  clearTimeout(closeDialog.t);
  const d = $('dlg'), box = d.querySelector('.dbox');
  d.classList.remove('closing');
  box.className = 'dbox' + (cls ? ' ' + cls : '');
  box.innerHTML = '<div class="dgrip" title="Drag to resize · double-click to reset"></div>' + html;
  let w = 0;
  try { w = +localStorage.getItem(drawerKey()) || 0; } catch { /* storage unavailable */ }
  applyDrawerWidth(w);
  d.hidden = false;
}
$('dlg').addEventListener('pointerdown', e => {
  const g = e.target.closest('.dgrip');
  if (!g || e.button !== 0) return;
  e.preventDefault();
  g.setPointerCapture(e.pointerId);
  document.body.classList.add('resizing');
  const move = ev => applyDrawerWidth(innerWidth - ev.clientX);
  const up = () => {
    g.removeEventListener('pointermove', move);
    g.removeEventListener('lostpointercapture', up);
    document.body.classList.remove('resizing');
    const w = parseInt($('dlg').querySelector('.dbox').style.width, 10);
    if (w) applyDrawerWidth(w, true);
  };
  g.addEventListener('pointermove', move);
  g.addEventListener('lostpointercapture', up);
});
$('dlg').addEventListener('dblclick', e => { if (e.target.closest('.dgrip')) applyDrawerWidth(0, true); });
function closeDialog() {
  if (dlgLocked || $('dlg').hidden) return;
  CL = null;
  SW = null;
  SI = null;
  const d = $('dlg');
  d.classList.add('closing'); // slides out, then goes away
  clearTimeout(closeDialog.t);
  closeDialog.t = setTimeout(() => {
    d.hidden = true;
    d.classList.remove('closing');
    d.querySelector('.dbox').innerHTML = '';
  }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160);
}
$('dlg').addEventListener('mousedown', e => { if (e.target.id === 'dlg') closeDialog(); });
$('dlg').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeDialog(); });

// ------------------------------------------------------------------ integrations

// IN: what the Integrations dialog shows. device = the sign-in code while waiting on GitHub.
const IN = { then: null, error: '', device: null, setup: false, tab: 'github' };
const METHOD = { device: 'GitHub sign-in', git: "git's login (Git Credential Manager)", token: 'personal access token' };

async function openIntegrations(then, tab) {
  Object.assign(IN, { then: then || null, error: '', setup: false }, tab ? { tab } : {});
  renderIntegrations(await api.integrations());
}
async function connected(status) {
  toast(`GitHub connected as @${status.github.login}`);
  loadGithub(true);
  IN.device = null;
  if (IN.then) { const t = IN.then; IN.then = null; closeDialog(); t(); } else renderIntegrations(status);
}
function renderIntegrations(st) {
  const g = st.github, d = IN.device;
  let gh;
  if (g.connected) {
    gh = `<div>Signed in as <b>${esc(g.name)}</b> <span class="mut">@${esc(g.login)}</span> · via ${METHOD[g.method] || g.method}.</div>`
      + '<div class="help">Used to list your repositories in Clone and to clone private ones. '
      + (g.method === 'git' ? "evolve-graph stores nothing: it asks git for the login when needed. Disconnect doesn't log git out."
        : 'The token is stored encrypted by Windows for your user account. Disconnect deletes it'
          + (g.method === 'device' ? '; to revoke it on GitHub too: Settings → Applications → Authorized OAuth Apps.' : '.'))
      + '</div>';
  } else if (d) {
    gh = '<div class="device"><div>Enter this code on GitHub <span class="mut">(already copied)</span>:</div>'
      + `<div class="ucode">${esc(d.userCode)}</div>`
      + '<div class="irow"><span class="spin"></span><span class="mut" style="flex:1">Waiting for you to authorize evolve-graph on GitHub…</span>'
      + '<button class="btn" id="ghReopen">Open GitHub again</button><button class="btn" id="ghCancel">Cancel</button></div>'
      + '<div class="help">If your organization appears with <b>Request</b>, its private repositories show up once an owner approves the app.</div></div>';
  } else {
    gh = '<div class="irow"><button class="btn primary" id="ghSignIn">Sign in with GitHub</button><button class="btn" id="ghGit">Use git\'s GitHub login</button></div>'
      + '<div class="help"><b>Sign in</b> opens github.com where you enter a short code (copied for you). '
      + "<b>Git's login</b> uses the GitHub login your pushes already use (Git Credential Manager): no approval or setup needed.</div>"
      + `<details id="ghSetup"${IN.setup ? ' open' : ''}><summary>Sign-in setup (once)${st.clientId ? ': configured' : ''}</summary><div class="help">`
      + '<ol><li><a href="https://github.com/settings/applications/new" target="_blank">Create an OAuth App on GitHub</a> (or under your organization\'s settings → Developer settings → OAuth Apps, which also avoids the org approval).</li>'
      + '<li>Name <b>evolve-graph</b>, Homepage URL and Authorization callback URL <b>http://localhost</b> (not used).</li>'
      + '<li>Register it, tick <b>Enable Device Flow</b>, and save.</li><li>Paste its <b>Client ID</b> below. No client secret is needed.</li></ol></div>'
      + `<div class="irow"><input id="ghCid" placeholder="Client ID (e.g. Ov23li…)" autocomplete="off" spellcheck="false" value="${esc(st.clientId || '')}"><button class="btn" id="ghCidSave">Save</button></div></details>`
      + '<details><summary>Advanced: use a personal access token</summary>'
      + '<div class="help">A <a href="https://github.com/settings/tokens/new?scopes=repo&description=evolve-graph" target="_blank">classic token with the <b>repo</b> scope</a> '
      + 'or a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank">fine-grained token</a> (Contents: Read, Metadata: Read). '
      + 'For organizations with SSO, click <b>Configure SSO → Authorize</b> next to the token on GitHub. Stored encrypted by Windows.</div>'
      + '<div class="irow"><input id="ghTok" type="password" placeholder="ghp_… or github_pat_…" autocomplete="off" spellcheck="false"><button class="btn" id="ghOn">Connect</button></div></details>'
      + (st.encryption ? '' : '<div class="err">Windows encryption isn\'t available here: sign-in and tokens can\'t be saved (git\'s login still works).</div>');
  }
  // one tab per integration (left), its settings on the right
  const tab = (id, name, on, note) => `<button class="itab${IN.tab === id ? ' on' : ''}" data-tab="${id}">`
    + `<span class="idot${on ? ' on' : ''}"></span><span><b>${name}</b><small>${note}</small></span></button>`;
  const panel = IN.tab === 'jira' ? jiraCard(st) : IN.tab === 'sentry' ? sentryCard(st)
    : `<div class="icard"><div class="ihead"><b>GitHub</b><span class="badge${g.connected ? ' on' : ''}">${g.connected ? 'Connected' : d ? 'Signing in…' : 'Not connected'}</span><span class="sp"></span>`
      + (g.connected ? '<button class="btn" id="ghOff">Disconnect</button>' : '') + '</div>'
      + gh + `<div class="err">${esc(IN.error)}</div></div>`;
  openDialog(`<div class="dhead"><h3>Integrations</h3><button class="dx" data-close title="Close">×</button></div>`
    + '<div class="itabs"><nav>'
    + tab('github', 'GitHub', g.connected, g.connected ? '@' + esc(g.login) : 'Clone your repositories')
    + tab('jira', 'Jira', st.jira.connected, st.jira.connected ? esc(st.jira.site.replace('https://', '')) : 'Issues and branches')
    + tab('sentry', 'Sentry', st.sentry.connected, st.sentry.connected ? esc(st.sentry.org) : 'Errors and stack traces')
    + `</nav><div class="dbody">${panel}</div></div>`, 'wide');
  IN.error = '';
  document.querySelectorAll('.itab').forEach(b => b.addEventListener('click', async () => {
    IN.tab = b.dataset.tab;
    renderIntegrations(await api.integrations());
  }));
  if (IN.tab === 'jira') bindJiraCard(st);
  if (IN.tab === 'sentry') bindSentryCard(st);
  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  const busy = (id, text) => { const b = $(id); if (b) { b.disabled = true; b.textContent = text; } };
  on('ghSignIn', async () => {
    busy('ghSignIn', 'Starting…');
    const r = await api.githubDeviceStart();
    if (r && r.ok) IN.device = r;
    else if (r && r.needClientId) { IN.setup = true; IN.error = 'Sign-in needs a one-time setup first: create the OAuth App and paste its Client ID below.'; }
    else IN.error = (r && r.error) || 'Could not start the sign-in.';
    renderIntegrations(await api.integrations());
    if (IN.setup && $('ghCid')) $('ghCid').focus();
  });
  on('ghGit', async () => {
    busy('ghGit', 'Asking git…');
    const r = await api.githubUseGit();
    if (r && r.ok) return connected(r.status);
    IN.error = (r && r.error) || "Could not use git's login.";
    renderIntegrations(await api.integrations());
  });
  on('ghCidSave', async () => {
    const r = await api.githubSetClientId($('ghCid').value);
    IN.setup = !(r && r.ok);
    IN.error = r && r.ok ? '' : (r && r.error) || 'Could not save.';
    renderIntegrations(r && r.ok ? r.status : await api.integrations());
    if (r && r.ok) toast('Saved. Now click Sign in with GitHub.');
  });
  on('ghOn', async () => {
    busy('ghOn', 'Checking…');
    const r = await api.githubConnect($('ghTok').value);
    if (r && r.ok) return connected(r.status);
    IN.error = (r && r.error) || 'Could not connect.';
    renderIntegrations(await api.integrations());
  });
  if ($('ghTok')) $('ghTok').addEventListener('keydown', e => { if (e.key === 'Enter') $('ghOn').click(); });
  if ($('ghCid')) $('ghCid').addEventListener('keydown', e => { if (e.key === 'Enter') $('ghCidSave').click(); });
  on('ghReopen', () => window.open(d.verificationUri, '_blank'));
  on('ghCancel', async () => { await api.githubDeviceCancel(); IN.device = null; renderIntegrations(await api.integrations()); });
  on('ghOff', async () => { renderIntegrations(await api.githubDisconnect()); toast('GitHub disconnected'); GH.list = null; loadGithub(); });
}
// Jira: site + email + API token; then the "Start work" branch name settings
const SAMPLE = { key: 'CPQ-571', summary: 'Display Cost Price and Sell Price on Quote Items', type: 'Story', project: 'CPQ' };
function jiraCard(st) {
  const j = st.jira, p = st.jiraPrefs;
  const head = `<div class="ihead"><b>Jira</b><span class="badge${j.connected ? ' on' : ''}">${j.connected ? 'Connected' : 'Not connected'}</span><span class="sp"></span>`
    + (j.connected ? '<button class="btn" id="jiOff">Disconnect</button>' : '') + '</div>';
  const conn = j.connected
    ? `<div>Signed in as <b>${esc(j.name)}</b> <span class="mut">${esc(j.email)}</span> on <a class="help" href="${esc(j.site)}" target="_blank" style="color:var(--acc)">${esc(j.site.replace('https://', ''))}</a>.</div>`
      + '<div class="help">Your open issues show on Home, and a repository shows the issue of its checked-out branch. The API token is stored encrypted by Windows for your user account; Disconnect deletes it '
      + '(revoke it on <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank">id.atlassian.com</a> too if you like).</div>'
    : (j.lost ? '<div class="err" style="margin-bottom:8px">The saved API token can\'t be read any more (it was saved before the app was renamed). Paste it again to reconnect.</div>' : '')
      + '<div class="help">Jira Cloud with your Atlassian email and an API token: it sees what you see in Jira, no admin approval needed. '
      + '<a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank">Create an API token</a> (Security → API tokens → <b>Create API token</b>), then paste it here. Stored encrypted by Windows.</div>'
      + `<div class="two"><div class="field"><label for="jiSite">Site</label><input id="jiSite" placeholder="your-company.atlassian.net" autocomplete="off" spellcheck="false" value="${esc(j.site || '')}"></div>`
      + `<div class="field"><label for="jiEmail">Email</label><input id="jiEmail" placeholder="you@company.com" autocomplete="off" spellcheck="false" value="${esc(j.email || '')}"></div></div>`
      + '<div class="irow"><input id="jiTok" type="password" placeholder="API token" autocomplete="off" spellcheck="false"><button class="btn primary" id="jiOn">Connect</button></div>';
  const prefs = '<details id="jiPrefs"' + (IN.jiraPrefsOpen ? ' open' : '') + '><summary>Start work: branch names</summary><div class="dbody" style="padding:0">'
    + '<div class="help">Placeholders: <code class="bn">{key}</code> CPQ-571 · <code class="bn">{Summary}</code> summary as written · '
    + '<code class="bn">{summary}</code> lowercase · <code class="bn">{type}</code> story, bug… · <code class="bn">{project}</code> CPQ. '
    + 'Spaces and characters git refuses become "-".</div>'
    + `<div class="two" style="grid-template-columns:1fr 110px 130px"><div class="field"><label for="jiTpl">Template</label><input id="jiTpl" value="${esc(p.template)}" spellcheck="false"></div>`
    + `<div class="field"><label for="jiMax">Max length</label><input id="jiMax" type="number" min="0" max="250" value="${p.max}" title="0 = no limit"></div>`
    + `<div class="field"><label for="jiBase">Start from</label><input id="jiBase" value="${esc(p.base)}" spellcheck="false" title="Default base branch (origin/… is used when it exists)"></div></div>`
    + '<div class="irow"><span class="help" style="flex:1">Example: <code class="bn" id="jiPrev"></code></span><button class="btn" id="jiSave">Save</button></div></div></details>';
  // After Push: move the pushed branch's issue (a transition or status name; empty = off)
  const statuses = [...new Set((ISS.list || []).map(i => i.status).filter(Boolean))];
  const push = '<details id="jiPush"' + (IN.jiraPushOpen || p.afterPush ? ' open' : '') + '><summary>After Push: move the issue'
    + (p.afterPush ? ` <span class="mut">to ${esc(p.afterPush)}</span>` : ' <span class="mut">(off)</span>') + '</summary><div class="dbody" style="padding:0">'
    + '<div class="help">After a successful Push of a branch that names an issue (e.g. <code class="bn">feature/CPQ-571-…</code>), move that issue in Jira. '
    + 'Enter a transition or a status name as your workflow calls it; leave empty to turn it off.</div>'
    + `<div class="irow"><input id="jiAfter" list="jiAfterList" value="${esc(p.afterPush)}" placeholder="None (off), e.g. Code Review" spellcheck="false">`
    + `<datalist id="jiAfterList">${statuses.map(s => `<option value="${esc(s)}">`).join('')}</datalist><button class="btn" id="jiPushSave">Save</button></div></div></details>`;
  return `<div class="icard">${head}${conn}${prefs}${push}<div class="err" id="jiErr">${esc(IN.jiraError || '')}</div></div>`;
}
function bindJiraCard(st) {
  IN.jiraError = '';
  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  const err = m => { $('jiErr').textContent = m; };
  on('jiOn', async () => {
    const b = $('jiOn');
    b.disabled = true; b.textContent = 'Checking…';
    const r = await api.jiraConnect({ site: $('jiSite').value, email: $('jiEmail').value, token: $('jiTok').value });
    if (r && r.ok) {
      toast(`Jira connected as ${r.status.jira.name}`);
      renderIntegrations(r.status);
      loadIssues(true);
      Object.assign(BD, { boards: null, data: null, error: '' });
      if (VIEW === 'jira') loadBoards(true);
      return;
    }
    b.disabled = false; b.textContent = 'Connect';
    err((r && r.error) || 'Could not connect.');
  });
  for (const id of ['jiSite', 'jiEmail', 'jiTok']) if ($(id)) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') $('jiOn').click(); });
  on('jiOff', async () => { renderIntegrations(await api.jiraDisconnect()); toast('Jira disconnected'); loadIssues(); Object.assign(BD, { boards: null, data: null, error: '' }); if (VIEW === 'jira') loadBoards(); });
  const preview = async () => {
    const sample = (ISS.list && ISS.list[0]) || SAMPLE;
    const n = await api.jiraBranchName(sample, $('jiTpl').value, parseInt($('jiMax').value, 10) || 0);
    if ($('jiPrev')) $('jiPrev').textContent = n || '';
  };
  if ($('jiTpl')) {
    $('jiTpl').addEventListener('input', preview);
    $('jiMax').addEventListener('input', preview);
    $('jiPrefs').addEventListener('toggle', e => { IN.jiraPrefsOpen = e.target.open; });
    preview();
  }
  on('jiSave', async () => {
    const r = await api.jiraPrefs({ template: $('jiTpl').value, max: parseInt($('jiMax').value, 10) || 0, base: $('jiBase').value });
    if (r && r.ok) { toast('Saved'); err(''); } else err((r && r.error) || 'Could not save.');
  });
  if ($('jiPush')) $('jiPush').addEventListener('toggle', e => { IN.jiraPushOpen = e.target.open; });
  on('jiPushSave', async () => {
    const r = await api.jiraPrefs({ afterPush: $('jiAfter').value });
    if (!r || !r.ok) return err((r && r.error) || 'Could not save.');
    const to = r.status.jiraPrefs.afterPush;
    toast(to ? `After Push, issues move to ${to}` : 'After Push: off');
    err('');
    renderIntegrations(r.status);
  });
  if ($('jiAfter')) $('jiAfter').addEventListener('keydown', e => { if (e.key === 'Enter') $('jiPushSave').click(); });
}

// Sentry: address (sentry.io by default) + a personal token; the organization; each repository's project
function sentryCard(st) {
  const s = st.sentry, host = s.host || 'https://sentry.io';
  const tokenUrl = `${host}/settings/account/api/auth-tokens/`;
  const head = `<div class="ihead"><b>Sentry</b><span class="badge${s.connected ? ' on' : ''}">${s.connected ? 'Connected' : 'Not connected'}</span><span class="sp"></span>`
    + (s.connected ? '<button class="btn" id="seOff">Disconnect</button>' : '') + '</div>';
  if (!s.connected) {
    return `<div class="icard">${head}`
      + (s.lost ? '<div class="err" style="margin-bottom:8px">The saved token can\'t be read any more. Paste it again to reconnect.</div>' : '')
      + '<div class="help">Unresolved errors of your apps on Home and in each repository, with their stack traces: a frame opens its file in your editor. '
      + `<a href="${esc(tokenUrl)}" target="_blank">Create a personal token</a> (Settings → Account → API → Personal Tokens) with the scopes `
      + '<b>org:read</b>, <b>project:read</b>, <b>event:read</b> and <b>event:write</b> (to resolve and ignore issues), then paste it here. Stored encrypted by Windows.</div>'
      + `<div class="field"><label for="seHost">Sentry address</label><input id="seHost" placeholder="sentry.io" autocomplete="off" spellcheck="false" value="${esc(s.host && s.host !== 'https://sentry.io' ? s.host : '')}" title="sentry.io, or your self-hosted Sentry's address"></div>`
      + '<div class="irow"><input id="seTok" type="password" placeholder="Personal token (sntryu_…)" autocomplete="off" spellcheck="false"><button class="btn primary" id="seOn">Connect</button></div>'
      + `<div class="err" id="seErr">${esc(IN.sentryError || '')}</div></div>`;
  }
  const orgs = s.orgs.length > 1
    ? `<div class="irow"><span class="help" style="flex:1">Organization</span><select id="seOrg">${s.orgs.map(o => `<option value="${esc(o.slug)}"${o.slug === s.org ? ' selected' : ''}>${esc(o.name)} (${esc(o.slug)})</option>`).join('')}</select></div>`
    : '';
  return `<div class="icard">${head}`
    + `<div>Signed in as <b>${esc(s.name)}</b> <span class="mut">${esc(s.email)}</span> in <b>${esc(s.org)}</b> on <a class="help" href="${esc(host)}" target="_blank" style="color:var(--acc)">${esc(host.replace(/^https?:\/\//, ''))}</a>.</div>`
    + '<div class="help">The token is stored encrypted by Windows for your user account; Disconnect deletes it (revoke it in Sentry too if you like).</div>'
    + orgs
    + '<details id="seMap" open><summary>Projects and their repositories</summary><div class="help">The repository each project\'s code is in: its issues show there, '
    + 'and their stack frames open its files. Several projects can share one (a backend and a frontend). '
    + '<b>Auto</b> picks the Home repository named like the project, or whose name starts it (<code class="bn">cpq-api</code>, <code class="bn">cpq-web</code> → <code class="bn">cpq</code>).</div>'
    + '<div id="seProjects" class="help">Loading projects…</div></details>'
    + `<div class="err" id="seErr">${esc(IN.sentryError || '')}</div></div>`;
}
async function loadSentryProjects(fresh) {
  const box = $('seProjects');
  if (!box) return;
  const r = await api.sentryProjects(fresh);
  if (!$('seProjects')) return;
  if (!r || !r.ok) { box.innerHTML = `<span class="err">${esc((r && r.error) || 'Could not load the projects.')}</span>`; return; }
  if (!r.projects.length) { box.textContent = 'No projects in this organization.'; return; }
  const title = p => { const x = r.repos.find(y => y.path === p); return x ? x.title : p; };
  box.innerHTML = '<table class="semap">' + r.projects.map(p => {
    const auto = p.how === 'guess' ? `Auto: ${esc(title(p.repo))}` : 'Auto: no repository matches';
    const cur = p.how === 'set' ? p.repo : p.how === 'off' ? 'off' : 'auto';
    return `<tr><td title="${esc(p.name)}${p.platform ? ' · ' + esc(p.platform) : ''}">${esc(p.slug)}${p.platform ? ` <span class="mut">${esc(p.platform)}</span>` : ''}</td>`
      + `<td><select data-semap="${esc(p.id)}">`
      + `<option value="auto"${cur === 'auto' ? ' selected' : ''}>${auto}</option><option value="off"${cur === 'off' ? ' selected' : ''}>None</option>`
      + r.repos.map(x => `<option value="${esc(x.path)}"${cur === x.path ? ' selected' : ''}>${esc(x.title)}</option>`).join('')
      + '</select></td></tr>';
  }).join('') + '</table>';
}
function bindSentryCard() {
  IN.sentryError = '';
  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  const err = m => { if ($('seErr')) $('seErr').textContent = m; };
  on('seOn', async () => {
    const b = $('seOn');
    b.disabled = true; b.textContent = 'Checking…';
    const r = await api.sentryConnect({ host: $('seHost').value, token: $('seTok').value });
    if (r && r.ok) {
      toast(`Sentry connected as ${r.status.sentry.name || r.status.sentry.email}`);
      renderIntegrations(r.status);
      Object.assign(SE, { list: null, error: '' });
      loadSentry(true);
      return;
    }
    b.disabled = false; b.textContent = 'Connect';
    err((r && r.error) || 'Could not connect.');
  });
  for (const id of ['seHost', 'seTok']) if ($(id)) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') $('seOn').click(); });
  on('seOff', async () => { renderIntegrations(await api.sentryDisconnect()); toast('Sentry disconnected'); Object.assign(SE, { list: null, error: '' }); loadSentry(); });
  if ($('seOrg')) {
    $('seOrg').addEventListener('change', async e => {
      const r = await api.sentryOrg(e.target.value);
      if (!r || !r.ok) return err((r && r.error) || 'Could not switch.');
      renderIntegrations(r.status);
      Object.assign(SE, { list: null, error: '', proj: '' });
      loadSentry(true);
    });
  }
  if ($('seProjects')) {
    $('seProjects').addEventListener('change', async e => {
      const sel = e.target.closest('[data-semap]');
      if (!sel) return;
      const r = await api.sentryMap(sel.dataset.semap, sel.value);
      if (!r || !r.ok) { err((r && r.error) || 'Could not save.'); return loadSentryProjects(); }
      err('');
      toast('Saved');
      loadSentryProjects();
      loadSentry(true);
    });
    loadSentryProjects();
  }
}

api.onGithubDeviceDone(async r => {
  IN.device = null;
  if (r.ok) return connected(r.status);
  IN.error = r.error;
  if (!$('dlg').hidden) renderIntegrations(await api.integrations());
  else toast('GitHub sign-in: ' + r.error);
});

// ------------------------------------------------------------------ My issues (Jira)

const ISS = { list: null, error: '', connected: null, loading: false };
// Issue type icons like Jira's: bug, task (checkbox), story (bookmark), epic (lightning), sub-task.
// Matched by name in English or Portuguese (Problema, Tarefa, História…).
// type icons and priority marks: the shared ticket module (../web/ticket.js)
const T = globalThis.GGTicket;
const typeIcon = T.typeIcon, PRIO = T.PRIO;
const GROUPS = [['indeterminate', 'In progress'], ['new', 'To do'], ['done', 'Done']];

async function loadIssues(fresh) {
  if (ISS.loading) return;
  ISS.loading = true;
  renderIssues();
  try {
    const r = await api.jiraIssues(fresh);
    if (r && r.ok) Object.assign(ISS, { list: r.issues, error: '', connected: true, site: r.site });
    else if (r && r.notConnected) Object.assign(ISS, { list: null, error: '', connected: false });
    else Object.assign(ISS, { error: (r && r.error) || 'Could not load your issues.', connected: true });
  } finally {
    ISS.loading = false;
    renderIssues();
  }
}
/** Home repositories whose checked-out branch names this issue. */
function checkedOutIn(key) {
  const re = new RegExp(`(^|[^A-Za-z0-9])${key}(?![0-9])`, 'i');
  return repos.filter(r => { const s = status.get(r.path); return s && s.ok && s.branch && re.test(s.branch); }).map(r => r.title);
}
/** Initials in a colored circle (Jira assignees). */
function avatar(name) {
  const ini = String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) | 0;
  const colors = ['#4ea1ff', '#f78c40', '#57c785', '#e05d9e', '#b388ff', '#e2b340', '#36c2c2', '#ff6b6b'];
  return `<span class="iav" style="background:${colors[Math.abs(h) % colors.length]}" title="${esc(name || 'Unassigned')}">${esc(ini)}</span>`;
}
// Tickets as a table. board = the Jira view: an Assignee column instead of Updated.
// Click a column header to sort (again to reverse); the order applies to every table.
const SORT = { col: null, dir: 1 };
const CAT_ORDER = { indeterminate: 0, new: 1, done: 2 };
const PRIO_ORDER = { highest: 0, high: 1, medium: 2, low: 3, lowest: 4 };
const keyNum = k => [String(k).split('-')[0], +String(k).split('-')[1] || 0];
const SORTERS = {
  type: i => (i.type || '').toLowerCase(),
  key: i => keyNum(i.key),
  summary: i => i.summary.toLowerCase(),
  status: i => [CAT_ORDER[i.statusCat] ?? 3, i.status.toLowerCase()],
  priority: i => PRIO_ORDER[(i.priority || '').toLowerCase()] ?? 5,
  assignee: i => (i.assignee ? i.assignee.name.toLowerCase() : '￿'),
  updated: i => -i.updated,
};
const cmp = (a, b) => (Array.isArray(a) ? a.reduce((r, x, k) => r || cmp(x, b[k]), 0) : a < b ? -1 : a > b ? 1 : 0);
function sorted(list) {
  const f = SORT.col && SORTERS[SORT.col];
  return f ? list.slice().sort((a, b) => cmp(f(a), f(b)) * SORT.dir) : list;
}
function issueRow(i, board) {
  const [pg, pc] = PRIO[(i.priority || '').toLowerCase()] || ['', ''];
  const on = checkedOutIn(i.key);
  const who = board
    ? `<td class="c-who">${i.assignee ? `${avatar(i.assignee.name)}<span>${esc(i.assignee.name.split(' ')[0])}</span>` : '<span class="mut">Unassigned</span>'}</td>`
    : `<td class="c-upd mut" title="Updated ${new Date(i.updated).toLocaleString()}">${rel(i.updated / 1000)}</td>`;
  return `<tr class="issue${i.statusCat === 'done' ? ' done' : ''}" data-key="${esc(i.key)}" title="Click for details and its branch">`
    + `<td class="c-type">${typeIcon(i)}</td>`
    + `<td class="c-key"><a class="ikey" href="${esc(i.url)}" target="_blank" title="Open in Jira">${esc(i.key)}</a></td>`
    + `<td class="c-sum isum" title="${esc(i.summary)}${i.parent ? `\nin ${esc(i.parent.key)} · ${esc(i.parent.summary)}` : ''}"><div>`
    + `<span class="ist-t">${esc(i.summary)}</span>${i.parent ? `<span class="ipar">${esc(i.parent.key)} · ${esc(i.parent.summary)}</span>` : ''}</div></td>`
    + `<td class="c-st"><span class="ist ${esc(i.statusCat)}" title="${esc(i.status)}">${esc(i.status)}</span></td>`
    + `<td class="c-pri" style="color:${pc}" title="Priority: ${esc(i.priority)}">${pg ? `<b>${pg}</b> ${esc(i.priority)}` : ''}</td>`
    + who
    + `<td class="c-br ion" title="${on.length ? 'Its branch is checked out in ' + esc(on.join(', ')) : ''}">${on.length ? '⑂ ' + esc(on.join(', ')) : ''}</td></tr>`;
}
function issueTable(list, board) {
  const th = (col, label, cls) => {
    const on = col && SORT.col === col;
    return `<th class="${cls}${col ? ' sortable' : ''}${on ? ' on' : ''}"${col ? ` data-sort="${col}" title="Sort by ${label.toLowerCase() || col}"` : ''}>`
      + `${label}${on ? (SORT.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
  };
  return '<table class="jt"><thead><tr>'
    + th('type', '', 'c-type') + th('key', 'Key', 'c-key') + th('summary', 'Summary', 'c-sum') + th('status', 'Status', 'c-st')
    + th('priority', 'Priority', 'c-pri') + (board ? th('assignee', 'Assignee', 'c-who') : th('updated', 'Updated', 'c-upd'))
    + th(null, 'Branch', 'c-br')
    + `</tr></thead><tbody>${sorted(list).map(i => issueRow(i, board)).join('')}</tbody></table>`;
}
// header clicks sort every table (Home's My issues and the Jira view)
document.addEventListener('click', e => {
  const th = e.target.closest('.jt th[data-sort]');
  if (!th) return;
  const col = th.dataset.sort;
  if (SORT.col === col) { if (SORT.dir > 0) SORT.dir = -1; else SORT.col = null; } else Object.assign(SORT, { col, dir: 1 });
  renderIssues();
  renderBoard();
}, true);
function renderIssues() {
  const box = $('ilist'), n = $('nJira');
  $('ireload').hidden = $('ifilter').hidden = !ISS.connected;
  $('ireload').disabled = ISS.loading;
  $('ireload').textContent = ISS.loading ? 'Loading…' : '↻ Reload';
  n.textContent = ISS.connected === false ? 'connect' : '';
  if (ISS.connected === false) {
    $('icount').textContent = '';
    box.innerHTML = '<div class="icta"><div>Connect Jira to see the issues assigned to you here, and create the branch for one in a click.</div>'
      + '<button class="btn primary" id="iconnect">Connect Jira…</button></div>';
    return;
  }
  if (!ISS.list) {
    box.innerHTML = ISS.error
      ? `<div class="icta"><div class="err">${esc(ISS.error)}</div><button class="btn" id="iretry">Try again</button></div>`
      : '<div class="jrows" style="padding:14px;display:flex;flex-direction:column;gap:12px"><div class="skel" style="width:70%"></div><div class="skel" style="width:90%"></div><div class="skel" style="width:60%"></div></div>';
    return;
  }
  const q = $('ifilter').value.trim().toLowerCase();
  const list = ISS.list.filter(i => !q || i.key.toLowerCase().includes(q) || i.summary.toLowerCase().includes(q) || i.status.toLowerCase().includes(q));
  $('icount').textContent = q ? `${list.length} of ${ISS.list.length}` : ISS.list.length;
  const groups = GROUPS.map(([cat, title]) => [title, list.filter(i => i.statusCat === cat)])
    .concat([['Other', list.filter(i => !GROUPS.some(([c]) => c === i.statusCat))]]);
  box.innerHTML = (ISS.error ? `<div class="err" style="margin-bottom:8px">${esc(ISS.error)}</div>` : '')
    + (groups.filter(([, l]) => l.length).map(([title, l]) => `<div class="igroup">${title}<span>${l.length}</span></div><div class="jrows">${issueTable(l, false)}</div>`).join('')
      || `<div class="icta">${q ? 'No issues match.' : 'Nothing assigned to you that is still open. 🎉'}</div>`);
}
$('ilist').addEventListener('click', e => {
  if (e.target.closest('#iconnect')) return openIntegrations(null, 'jira');
  if (e.target.closest('#iretry')) return loadIssues(true);
  if (e.target.closest('a')) return; // the key opens the issue in Jira
  const it = e.target.closest('.issue');
  if (it) openStart(ISS.list.find(i => i.key === it.dataset.key));
});
$('ifilter').addEventListener('input', renderIssues);
$('ireload').addEventListener('click', () => loadIssues(true));

// ------------------------------------------------------------------ Jira view: a board's sprints and backlog

// BD.data = {sprints: [{id, name, state, goal, start, end, issues}], backlog: [issues]} of BD.board
const BD = { connected: null, boards: null, board: null, me: null, site: '', data: null, error: '', loading: false, shut: new Set(['backlog']) };
const loadedFor = new Set(); // sprints opened by default once (active ones), per board

async function loadBoards(fresh) {
  BD.loading = true;
  renderBoard();
  const r = await api.jiraBoards(fresh);
  BD.loading = false;
  if (r && r.notConnected) { Object.assign(BD, { connected: false, boards: null, data: null }); return renderBoard(); }
  if (!r || !r.ok) { Object.assign(BD, { connected: true, error: (r && r.error) || 'Could not load your boards.' }); return renderBoard(); }
  Object.assign(BD, { connected: true, boards: r.boards, me: r.me, site: r.site, error: '' });
  // the remembered board, else one of the project you have issues in, else the first
  const proj = ISS.list && ISS.list[0] && ISS.list[0].project;
  const pick = r.boards.find(b => b.id === (BD.board || r.board)) || r.boards.find(b => b.project === proj && b.type === 'scrum')
    || r.boards.find(b => b.project === proj) || r.boards[0];
  BD.board = pick ? pick.id : null;
  if (BD.board) loadBacklog(fresh); else renderBoard();
}
async function loadBacklog(fresh) {
  const id = BD.board;
  BD.loading = true;
  if (fresh !== true) BD.data = null;
  renderBoard();
  const r = await api.jiraBacklog(id, fresh);
  if (BD.board !== id) return; // another board was picked meanwhile
  BD.loading = false;
  if (r && r.ok) {
    BD.data = { sprints: r.sprints, backlog: r.backlog };
    BD.error = '';
    if (!loadedFor.has(id)) { // first look at a board: active sprints open, the rest folded
      loadedFor.add(id);
      for (const s of r.sprints) (s.state === 'active' ? BD.shut.delete('s' + s.id) : BD.shut.add('s' + s.id));
      if (!r.sprints.length) BD.shut.delete('backlog'); // kanban: the backlog is all there is
    }
  } else BD.error = (r && r.error) || 'Could not load the board.';
  renderBoard();
}
const day = t => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
function sectionHtml(id, title, state, sub, goal, issues, all) {
  const n = c => all.filter(i => i.statusCat === c).length, tot = all.length || 1;
  const prog = all.length ? `<span class="sprog" title="${n('done')} done · ${n('indeterminate')} in progress · ${n('new')} to do">`
    + `<i style="width:${n('done') / tot * 100}%;background:var(--add)"></i><i style="width:${n('indeterminate') / tot * 100}%;background:var(--acc)"></i></span>` : '';
  return `<div class="sprint${BD.shut.has(id) ? ' shut' : ''}" data-sec="${id}">`
    + `<div class="shead"><span class="tw">▾</span><b>${esc(title)}</b>${state ? `<span class="sstate ${state}">${state}</span>` : ''}`
    + (sub ? `<span class="sdates">${sub}</span>` : '')
    + `<span class="sbar">${issues.length === all.length ? all.length : `${issues.length} of ${all.length}`} issue${all.length == 1 ? '' : 's'}${prog}</span></div>`
    + (goal ? `<div class="sgoal">🎯 ${esc(goal)}</div>` : '')
    + `<div class="jrows">${issues.length ? issueTable(issues, true) : '<div class="sempty">No issues' + (all.length ? ' match.' : '.') + '</div>'}</div></div>`;
}
function renderBoard() {
  const box = $('blist'), on = BD.connected;
  $('bfilter').hidden = $('breload').hidden = $('bminew').hidden = !on || !BD.boards;
  $('breload').disabled = BD.loading;
  $('breload').textContent = BD.loading ? 'Loading…' : '↻ Reload';
  $('isite').textContent = BD.site ? BD.site.replace('https://', '') : '';
  // which backlog: named by its project (a Jira backlog belongs to a board, but that's an
  // implementation detail); the board's name only when one project has several
  const label = b => {
    const proj = b.projectName ? `${b.projectName}${b.project ? ` (${b.project})` : ''}` : b.project || b.name;
    const many = BD.boards.filter(x => x.project && x.project === b.project).length > 1;
    return many || !b.project ? `${proj} · ${b.name}` : proj;
  };
  const cur = BD.boards && BD.boards.find(b => b.id === BD.board);
  $('bselect').hidden = !on || !BD.boards || BD.boards.length < 2;
  $('bproj').hidden = !on || !cur || BD.boards.length >= 2;
  $('bproj').textContent = cur ? label(cur) : '';
  if (BD.boards) {
    const opts = BD.boards.map(b => `<option value="${b.id}"${b.id === BD.board ? ' selected' : ''}>${esc(label(b))}</option>`).join('');
    if ($('bselect').innerHTML !== opts) $('bselect').innerHTML = opts;
  }
  if (on === false) {
    box.innerHTML = '<div class="icta"><b>Jira</b><div>Connect Jira to see your board here: the sprints, the backlog and their tickets, and start a branch for any of them.</div>'
      + '<button class="btn primary" id="bconnect">Connect Jira…</button></div>';
    return;
  }
  if (BD.error && !BD.data) { box.innerHTML = `<div class="icta"><div class="err">${esc(BD.error)}</div><button class="btn" id="bretry">Try again</button></div>`; return; }
  if (BD.boards && !BD.boards.length) { box.innerHTML = '<div class="icta">No Jira Software boards you can see.</div>'; return; }
  if (!BD.data) {
    box.innerHTML = '<div class="jrows" style="padding:14px;display:flex;flex-direction:column;gap:12px"><div class="skel" style="width:40%"></div><div class="skel" style="width:85%"></div><div class="skel" style="width:70%"></div><div class="skel" style="width:60%"></div></div>';
    return;
  }
  const q = $('bfilter').value.trim().toLowerCase(), mine = $('bmine').checked;
  const keep = i => (!mine || (i.assignee && i.assignee.id === BD.me))
    && (!q || i.key.toLowerCase().includes(q) || i.summary.toLowerCase().includes(q) || i.status.toLowerCase().includes(q) || (i.assignee && i.assignee.name.toLowerCase().includes(q)));
  const d = BD.data;
  box.innerHTML = (BD.error ? `<div class="err" style="margin-bottom:8px">${esc(BD.error)}</div>` : '')
    + d.sprints.map(s => sectionHtml('s' + s.id, s.name, s.state, s.start ? `${day(s.start)} – ${day(s.end)}` : '', s.goal, s.issues.filter(keep), s.issues)).join('')
    + sectionHtml('backlog', 'Backlog', '', '', '', d.backlog.filter(keep), d.backlog);
}
/** An issue anywhere on the board (for Start work). */
const boardIssue = key => BD.data && [...BD.data.sprints.flatMap(s => s.issues), ...BD.data.backlog].find(i => i.key === key);
$('blist').addEventListener('click', e => {
  if (e.target.closest('#bconnect')) return openIntegrations(null, 'jira');
  if (e.target.closest('#bretry')) return BD.boards ? loadBacklog(true) : loadBoards(true);
  if (e.target.closest('a')) return; // the key opens the issue in Jira
  const head = e.target.closest('.shead');
  if (head) {
    const sec = head.parentElement, id = sec.dataset.sec;
    BD.shut.has(id) ? BD.shut.delete(id) : BD.shut.add(id);
    sec.classList.toggle('shut', BD.shut.has(id));
    return;
  }
  const it = e.target.closest('.issue');
  if (it) {
    const sp = BD.data && BD.data.sprints.find(s => s.issues.some(i => i.key === it.dataset.key));
    openStart(boardIssue(it.dataset.key), { sprint: sp ? sp.name : 'Backlog' });
  }
});
$('bselect').addEventListener('change', e => { BD.board = +e.target.value; loadBacklog(); });
$('bfilter').addEventListener('input', renderBoard);
$('bmine').addEventListener('change', renderBoard);
$('breload').addEventListener('click', () => loadBacklog(true));

// ------------------------------------------------------------------ GitHub view: your repositories, cloned or not

const GH = { list: null, error: '', connected: null, login: '', loading: false };
/** "owner/name" (lowercase) of a GitHub remote URL (https, ssh, scp-style), else null. */
function ghSlug(url) {
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url || '');
  return m ? (m[1] + '/' + m[2]).toLowerCase() : null;
}
async function loadGithub(fresh) {
  if (GH.loading) return;
  GH.loading = true;
  renderGithub();
  try {
    const st = await api.integrations();
    GH.connected = st.github.connected;
    GH.login = st.github.login || '';
    if (!GH.connected) { GH.list = null; PL.data = null; renderPulls(); return; }
    loadPulls(fresh);
    const r = await api.githubRepos(fresh);
    if (r && r.ok) Object.assign(GH, { list: r.repos, error: '' });
    else GH.error = (r && r.error) || 'Could not load your repositories.';
  } finally {
    GH.loading = false;
    renderGithub();
  }
}
function renderGithub() {
  const box = $('glist');
  $('greload').hidden = $('gfilter').hidden = !GH.connected;
  $('greload').disabled = GH.loading;
  $('greload').textContent = GH.loading ? 'Loading…' : '↻ Reload';
  $('glogin').textContent = GH.login ? '@' + GH.login : '';
  $('nGithub').textContent = GH.connected === false ? 'connect' : '';
  if (GH.connected === false) {
    $('gcount').textContent = '';
    box.innerHTML = '<div class="icta"><b>GitHub</b><div>Connect GitHub to see your repositories here (yours, your organizations\') and clone any of them in a click.</div>'
      + '<button class="btn primary" id="gconnect">Connect GitHub…</button></div>';
    return;
  }
  if (!GH.list) {
    box.innerHTML = GH.error
      ? `<div class="icta"><div class="err">${esc(GH.error)}</div><button class="btn" id="gretry">Try again</button></div>`
      : '<div class="jrows" style="padding:14px;display:flex;flex-direction:column;gap:12px"><div class="skel" style="width:60%"></div><div class="skel" style="width:85%"></div><div class="skel" style="width:50%"></div></div>';
    return;
  }
  // which of them are already on Home (matched by their origin URL)
  const local = new Map();
  for (const r of repos) { const s = status.get(r.path), k = s && ghSlug(s.remote); if (k && !local.has(k)) local.set(k, r); }
  const q = $('gfilter').value.trim().toLowerCase();
  const list = GH.list.filter(r => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q));
  $('gcount').textContent = q ? `${list.length} of ${GH.list.length}` : GH.list.length;
  const row = r => {
    const here = local.get(r.fullName.toLowerCase());
    return `<div class="grow" data-full="${esc(r.fullName)}"><div style="min-width:0"><div class="gname"><span>${esc(r.fullName)}</span>`
      + (r.private ? '<span class="tag">private</span>' : '') + (r.fork ? '<span class="tag">fork</span>' : '') + (r.archived ? '<span class="tag">archived</span>' : '') + '</div>'
      + `<div class="gdesc">${esc(r.description || 'No description')}</div></div>`
      + `<span class="iupd" title="Last push">pushed ${rel(Date.parse(r.pushedAt) / 1000)}</span>`
      + (here ? `<button class="btn gact" data-open="${esc(here.path)}" title="On Home as ${esc(here.title)}">Open</button>`
        : '<button class="btn gact" data-clone>Clone…</button>') + '</div>';
  };
  const onHome = list.filter(r => local.has(r.fullName.toLowerCase())), rest = list.filter(r => !local.has(r.fullName.toLowerCase()));
  box.innerHTML = (GH.error ? `<div class="err" style="margin-bottom:8px">${esc(GH.error)}</div>` : '')
    + (onHome.length ? `<div class="igroup">On Home<span>${onHome.length}</span></div><div class="jrows">${onHome.map(row).join('')}</div>` : '')
    + (rest.length ? `<div class="igroup">Not cloned<span>${rest.length}</span></div><div class="jrows">${rest.slice(0, 300).map(row).join('')}</div>` : '')
    || `<div class="icta">${q ? 'No repositories match.' : 'No repositories.'}</div>`;
}
$('glist').addEventListener('click', e => {
  if (e.target.closest('#gconnect')) return openIntegrations(() => { setView('github'); loadGithub(true); }, 'github');
  if (e.target.closest('#gretry')) return loadGithub(true);
  const open = e.target.closest('[data-open]');
  if (open) return api.open(open.dataset.open);
  const row = e.target.closest('.grow');
  if (row && e.target.closest('[data-clone]')) openClone(GH.list.find(r => r.fullName === row.dataset.full));
});
$('gfilter').addEventListener('input', renderGithub);
$('greload').addEventListener('click', () => loadGithub(true));

// ------------------------------------------------------------------ GitHub view: your pull requests

// Above the repositories: your open pull requests and the ones waiting for your review.
const PL = { data: null, error: '', loading: false };
const PR_ICON = '<svg class="pst" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="12.5" r="1.6"/><path d="M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.8"/><path d="M9.3 3 7.8 4.5 9.3 6" stroke-linejoin="round"/></g></svg>';
async function loadPulls(fresh) {
  if (PL.loading || !api.githubPulls) return;
  PL.loading = true;
  try {
    const r = await api.githubPulls(fresh);
    if (r && r.ok) Object.assign(PL, { data: { mine: r.mine, review: r.review }, error: '' });
    else if (r && r.notConnected) PL.data = null;
    else PL.error = (r && r.error) || 'Could not load your pull requests.';
  } finally {
    PL.loading = false;
    renderPulls();
  }
}
function renderPulls() {
  const box = $('gprs');
  if (!GH.connected || (!PL.data && !PL.error)) { box.innerHTML = ''; return; }
  const q = $('gfilter').value.trim().toLowerCase();
  const keep = p => !q || p.title.toLowerCase().includes(q) || p.repo.toLowerCase().includes(q) || String(p.number) === q.replace('#', '');
  const row = (p, who) => `<a class="prow ${p.state}" href="${esc(p.url)}" target="_blank" title="Open on GitHub">${PR_ICON}`
    + `<div style="min-width:0"><div class="prt">${esc(p.title)}</div><div class="prm">${esc(p.repo)} #${p.number}${who && p.author ? ' · by ' + esc(p.author) : ''}`
    + `${p.state === 'draft' ? ' · draft' : ''}${p.comments ? ` · ${p.comments} comment${p.comments === 1 ? '' : 's'}` : ''}</div></div>`
    + `<span class="prm">updated ${rel(p.updated / 1000)}</span></a>`;
  const group = (title, list, who) => {
    const shown = list.filter(keep);
    return `<div class="igroup">${title}<span>${shown.length}</span></div>`
      + (shown.length ? `<div class="jrows">${shown.map(p => row(p, who)).join('')}</div>` : `<div class="mut" style="font-size:12px">${q ? 'None match.' : 'None open.'}</div>`);
  };
  box.innerHTML = PL.error && !PL.data ? `<div class="err">${esc(PL.error)}</div>`
    : group('My pull requests', PL.data.mine, false) + group('Review requested', PL.data.review, true);
}
$('gfilter').addEventListener('input', renderPulls);
$('views').addEventListener('click', e => { if (e.target.closest('[data-view="github"]') && GH.connected) loadPulls(false); });

// ------------------------------------------------------------------ Sentry view: the organization's unresolved issues

// SE.repos = {projectId: {path, title}}: the Home repository each project's code is in
const SE = { list: null, error: '', connected: null, loading: false, repos: {}, org: '', proj: '' };
try { SE.proj = localStorage.getItem('gg:sentryProject') || ''; } catch { /* storage unavailable */ }
const G = globalThis.GGSentry;
const sctx = { esc, rel };

async function loadSentry(fresh) {
  if (SE.loading) return;
  SE.loading = true;
  renderSentry();
  try {
    const r = await api.sentryIssues(fresh);
    if (r && r.ok) Object.assign(SE, { list: r.issues, error: '', connected: true, repos: r.repos || {}, org: r.org });
    else if (r && r.notConnected) Object.assign(SE, { list: null, error: '', connected: false });
    else Object.assign(SE, { error: (r && r.error) || 'Could not load the issues.', connected: true });
  } catch (e) {
    Object.assign(SE, { error: e.message, connected: true });
  } finally {
    SE.loading = false;
    renderSentry();
  }
}
function renderSentry() {
  const box = $('slist'), n = $('nSentry');
  $('sreload').hidden = $('sfilter').hidden = !SE.connected;
  $('sreload').disabled = SE.loading;
  $('sreload').textContent = SE.loading ? 'Loading…' : '↻ Reload';
  $('sorg').textContent = SE.connected && SE.org ? SE.org : '';
  n.textContent = SE.connected === false ? 'connect' : SE.list && SE.list.length ? String(SE.list.length) : '';
  if (SE.connected === false) {
    $('scount').textContent = '';
    $('sproj').hidden = true;
    box.innerHTML = '<div class="icta"><b>Sentry</b><div>Connect Sentry to see your apps\' unresolved errors here and in each repository, '
      + 'with their stack traces: a frame opens its file in your editor.</div><button class="btn primary" id="sconnect">Connect Sentry…</button></div>';
    return;
  }
  if (!SE.list) {
    box.innerHTML = SE.error
      ? `<div class="icta"><div class="err">${esc(SE.error)}</div><button class="btn" id="sretry">Try again</button></div>`
      : '<div class="jrows" style="padding:14px;display:flex;flex-direction:column;gap:12px"><div class="skel" style="width:70%"></div><div class="skel" style="width:90%"></div><div class="skel" style="width:60%"></div></div>';
    return;
  }
  // project filter: the projects that have issues, with their counts
  const projects = new Map();
  for (const i of SE.list) { const p = projects.get(i.project.id) || { ...i.project, n: 0 }; p.n++; projects.set(i.project.id, p); }
  if (SE.proj && !projects.has(SE.proj)) SE.proj = '';
  const sel = $('sproj');
  sel.hidden = projects.size < 2;
  sel.innerHTML = `<option value="">All projects (${SE.list.length})</option>`
    + [...projects.values()].sort((a, b) => a.slug.localeCompare(b.slug)).map(p => `<option value="${esc(p.id)}"${p.id === SE.proj ? ' selected' : ''}>${esc(p.slug)} (${p.n})</option>`).join('');
  const q = $('sfilter').value.trim().toLowerCase();
  const list = SE.list.filter(i => (!SE.proj || i.project.id === SE.proj)
    && (!q || [i.title, i.culprit, i.shortId, i.project.slug].some(x => String(x).toLowerCase().includes(q))));
  $('scount').textContent = q || SE.proj ? `${list.length} of ${SE.list.length}` : SE.list.length;
  const groups = new Map();
  for (const i of list) { if (!groups.has(i.project.id)) groups.set(i.project.id, []); groups.get(i.project.id).push(i); }
  box.innerHTML = (SE.error ? `<div class="err" style="margin-bottom:8px">${esc(SE.error)}</div>` : '')
    + ([...groups.entries()].map(([id, l]) => {
      const repo = SE.repos[id];
      return `<div class="sgroup">${esc(l[0].project.slug)}<span>${l.length}</span>${repo ? `<span class="mut">· ⑂ ${esc(repo.title)}</span>` : ''}</div>`
        + `<div class="slist">${l.map(i => G.row(i, sctx, { project: false })).join('')}</div>`;
    }).join('') || `<div class="icta">${q || SE.proj ? 'No issues match.' : 'No unresolved issues. 🎉'}</div>`);
}
$('slist').addEventListener('click', e => {
  if (e.target.closest('#sconnect')) return openIntegrations(() => loadSentry(true), 'sentry');
  if (e.target.closest('#sretry')) return loadSentry(true);
  const r = e.target.closest('.srow');
  if (r) openSentryIssue(SE.list.find(i => i.id === r.dataset.sid));
});
$('slist').addEventListener('keydown', e => { const r = e.target.closest('.srow'); if (r && e.key === 'Enter') r.click(); });
$('sfilter').addEventListener('input', renderSentry);
$('sreload').addEventListener('click', () => loadSentry(true));
$('sproj').addEventListener('change', e => {
  SE.proj = e.target.value;
  try { localStorage.setItem('gg:sentryProject', SE.proj); } catch { /* storage unavailable */ }
  renderSentry();
});

// The issue drawer: issue + latest event; frames found in the project's repository open in the editor
let SI = null; // {issue, detail, error, repo, repoTitle, busy}
async function openSentryIssue(issue, fresh) {
  if (!issue) return;
  const w = SI = { issue, detail: null, error: '', repo: null, repoTitle: '' };
  renderSentryIssue();
  const r = await api.sentryIssue(issue.id, fresh);
  if (SI !== w) return;
  if (r && r.ok) Object.assign(w, { detail: r.issue, repo: r.repo, repoTitle: r.repoTitle });
  else w.error = (r && r.error) || (r && r.notConnected ? 'Sentry is not connected (Integrations).' : 'Could not load the issue.');
  renderSentryIssue();
}
function renderSentryIssue() {
  const w = SI;
  if (!w) return;
  const i = w.detail || w.issue, scroll = $('dlg').hidden ? 0 : ($('dlg').querySelector('.dbody') || {}).scrollTop || 0;
  openDialog('<div class="dhead">' + `<span class="sdot ${esc(i.level)}"></span>`
    + (i.url ? `<a class="tkey" href="${esc(i.url)}" target="_blank" title="Open in Sentry">${esc(i.shortId)} ↗</a>` : `<span class="tkey">${esc(i.shortId)}</span>`)
    + `<span class="mut">${esc(i.project.slug)}</span><span class="sp" style="flex:1"></span>`
    + `<button class="dx" data-sreload title="Reload from Sentry">↻</button><button class="dx" data-close title="Close (Esc)">×</button></div>`
    + `<div class="dbody">${G.body(w.issue, w.detail, sctx, { error: w.error, repoTitle: w.repoTitle })}</div>`, 'ticket');
  const b = $('dlg').querySelector('.dbody');
  if (b) b.scrollTop = scroll;
}
$('dlg').addEventListener('click', async e => {
  if (!SI) return;
  const w = SI;
  if (e.target.closest('[data-sreload]')) return openSentryIssue(w.issue, true);
  const f = e.target.closest('[data-sfile]');
  if (f) {
    e.preventDefault();
    if (w.repo) api.openIn(w.repo, 'editor', f.dataset.sfile, parseInt(f.dataset.sline, 10) || null);
    return;
  }
  const a = e.target.closest('[data-sact]');
  if (!a || a.disabled) return;
  a.disabled = true;
  const r = await api.sentrySetStatus(a.dataset.sid, a.dataset.sact);
  if (SI !== w) return;
  if (!r || !r.ok) { a.disabled = false; return toast('Sentry: ' + ((r && r.error) || 'could not change the issue.')); }
  toast(`${w.issue.shortId}: ${G.DONE[a.dataset.sact] || r.status}`);
  w.issue = { ...w.issue, status: r.status };
  if (w.detail) w.detail = { ...w.detail, status: r.status };
  renderSentryIssue();
  loadSentry(true);
});

// ------------------------------------------------------------------ views: Repositories, Jira, GitHub, Sentry

let VIEW = (() => { try { return localStorage.getItem('gg:homeView') || 'repos'; } catch { return 'repos'; } })();
function setView(v) {
  if (!['repos', 'jira', 'github', 'sentry'].includes(v)) v = 'repos';
  VIEW = v;
  try { localStorage.setItem('gg:homeView', v); } catch { /* storage unavailable */ }
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $('vRepos').hidden = v !== 'repos';
  $('vJira').hidden = v !== 'jira';
  $('vGithub').hidden = v !== 'github';
  $('vSentry').hidden = v !== 'sentry';
  if (v === 'github' && !GH.list && !GH.loading) loadGithub(false);
  if (v === 'jira' && !BD.boards && !BD.loading) loadBoards();
}
$('views').addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });

// ------------------------------------------------------------------ Start work: the issue's branch

// The ticket drawer: the ticket's details from Jira, and its branch (existing ones, or a new one).
// SW.branches: the chosen repository's branches ({local, remote, current, remote_name}), null while loading
// SW.detail: the full ticket (jira:issue), null while loading; ctx.sprint: the sprint it was clicked in
let SW = null;
async function openStart(issue, ctx = {}) {
  if (!issue) return;
  const d = await api.jiraStartDefaults(issue);
  if (!d) return;
  SW = { issue, sprint: ctx.sprint || '', repos: d.repos, repo: d.repo || (d.repos[0] && d.repos[0].path), base: d.base, fetch: d.fetch, branch: d.branch, busy: false, branches: null, detail: null, detailError: '' };
  renderStart();
  loadBranches();
  loadDetail();
}
async function loadDetail() {
  const w = SW, r = await api.jiraIssue(w.issue.key);
  if (SW !== w) return;
  if (r && r.ok) w.detail = r.issue; else w.detailError = (r && r.error) || 'Could not load the ticket.';
  renderDetail();
}
const siteOf = T.siteOf;
/** A ticket mentioned in the drawer (sub-task, link, parent) as something openStart() can open. */
const refIssue = (x, url) => ({ key: x.key, summary: x.summary || '', status: x.status || '', statusCat: x.statusCat || 'new', type: x.type || '', priority: '',
  project: x.key.split('-')[0], url: `${siteOf(url)}/browse/${x.key}`, parent: null, assignee: null, updated: 0 });
/** Click on a parent / sub-task / linked ticket in the drawer: show that ticket instead. */
function openRef(e) {
  const mv = e.target.closest('[data-tmove]');
  if (mv) { e.preventDefault(); return T.moveMenu(mv, mv.dataset.tmove, moveCtx()); }
  const a = e.target.closest('.tref[data-jopen]');
  if (!a) return;
  e.preventDefault();
  openStart(refIssue({ key: a.dataset.jopen, summary: a.dataset.sum }, SW && SW.issue.url));
}
// The ticket: the shared renderer (../web/ticket.js), as in a repository view's drawer.
const drawCtx = { esc, rel, avatar };
function renderDetail() {
  const w = SW;
  if (!w || !$('tdMeta')) return;
  const i = w.detail ? { ...w.issue, ...w.detail } : w.issue;
  $('tdHead').innerHTML = T.head(i, { sprint: w.sprint });
  $('tdMeta').innerHTML = T.meta(i, w.detail, drawCtx);
  $('tdType').innerHTML = typeIcon(i); // known once the details arrive
  $('tdBody').innerHTML = w.detail ? T.sections(w.detail, drawCtx)
    : w.detailError ? `<div class="err">${esc(w.detailError)}</div>` : T.loading();
}
// Move to…: the issue's transitions under its status; afterwards the drawer, My issues and the board catch up
const moveCtx = () => ({
  transitions: key => api.jiraTransitions(key),
  transition: (key, id) => api.jiraTransition(key, id),
  menu: listMenu, menuOpen: () => !$('menu').hidden, toast,
  after: key => {
    if (SW && SW.issue.key === key) { SW.detail = null; loadDetail(); }
    loadIssues(true);
    if (BD.board) loadBacklog(true);
  },
});
async function loadBranches() {
  const w = SW;
  if (!w || !w.repo) return;
  const repo = w.repo;
  w.branches = null;
  w.showNew = null; // decided once the branches are known
  renderBranches();
  const r = await api.repoBranches(repo);
  if (SW !== w || w.repo !== repo) return; // another repository was picked meanwhile
  w.branches = r && r.ok ? r : { error: (r && r.error) || 'Could not read the branches.' };
  renderBranches();
}
/** Branches of the chosen repository that carry the issue key, one entry per name (local and/or remote). */
function issueBranches() {
  const b = SW.branches;
  if (!b || b.error) return [];
  const re = new RegExp(`(^|[^A-Za-z0-9])${SW.issue.key}(?![0-9])`, 'i'), by = new Map();
  const add = (name, t, where) => {
    if (!re.test(name)) return;
    const e = by.get(name) || { name, t: 0, local: false, remotes: [] };
    e.t = Math.max(e.t, t);
    if (where) e.remotes.push(where); else e.local = true;
    by.set(name, e);
  };
  for (const x of b.local) add(x.name, x.t, null);
  for (const x of b.remote) { const i = x.name.indexOf('/'); add(x.name.slice(i + 1), x.t, x.name.slice(0, i)); }
  return [...by.values()].sort((a, c) => c.t - a.t);
}
function renderStart() {
  const w = SW, i = w.issue;
  // repository: a dropdown, each option with what's checked out there
  const pick = w.repos.length
    ? '<select id="swRepo" title="Repository">' + w.repos.map(r => {
      const s = status.get(r.path), br = s && s.ok ? s.branch || 'detached' : '';
      return `<option value="${esc(r.path)}"${r.path === w.repo ? ' selected' : ''}>${esc(r.title)}${SIDE[r.side] ? ` (${SIDE[r.side]})` : ''}${br ? ` · ${esc(br)}` : ''}</option>`;
    }).join('') + '</select>'
    : '<span class="err">No repositories on Home yet: add or clone one first.</span>';
  openDialog(`<div class="dhead"><span id="tdType">${typeIcon(i)}</span>`
    + `<a class="tkey" href="${esc(i.url)}" target="_blank" title="Open in Jira">${esc(i.key)} ↗</a><span class="thead" id="tdHead"></span><span class="sp" style="flex:1"></span>`
    + '<button class="dx" data-close title="Close (Esc)">×</button></div><div class="dbody">'
    + `<h3 class="tsum">${esc(i.summary)}</h3>`
    + '<div class="tline" id="tdMeta"></div>'
    + '<div id="tdBody"></div></div>'
    // the branch: pinned at the bottom, next to the buttons
    + '<div class="tfoot">'
    + `<div class="trow"><span class="tlab">Repository</span>${pick}</div>`
    + `<div class="trow trow-top"><span class="tlab">Branches</span><div id="swExisting"></div></div>`
    + '<div class="trow" id="swNewRow" hidden><span class="tlab">New branch</span>'
    + `<input id="swName" value="${esc(w.branch)}" spellcheck="false" title="Branch name (from your template in Integrations → Jira)">`
    + '<span class="mut">from</span>'
    + `<input id="swBase" list="swBases" value="${esc(w.base)}" spellcheck="false" placeholder="Start from…" title="Branch to start from: pick one of the repository's branches">`
    + `<label class="chk" title="Fetch first, so it starts from the newest commit"><input type="checkbox" id="swFetch"${w.fetch ? ' checked' : ''}><span>Fetch</span></label>`
    + '<datalist id="swBases"></datalist></div>'
    + '<div class="tnote" id="swNoteRow"><span class="help" id="swNote"></span><span class="err" id="swErr"></span></div>'
    + '<div class="tbtns"><span class="help">Nothing is changed in Jira.</span><span class="sp"></span>'
    + '<button class="btn" data-close>Close</button><button class="btn" id="swNew" hidden>+ New branch</button>'
    + '<button class="btn primary" id="swGo" hidden>Create branch &amp; open</button></div></div>', 'ticket');
  $('tdBody').addEventListener('click', openRef);
  $('tdMeta').addEventListener('click', openRef);
  $('tdHead').addEventListener('click', openRef);
  renderDetail();
  $('swName').addEventListener('input', e => { w.branch = e.target.value; w.nameEdited = true; updateStart(); });
  $('swBase').addEventListener('input', e => { w.base = e.target.value; updateStart(); });
  $('swFetch').addEventListener('change', e => { w.fetch = e.target.checked; });
  if ($('swRepo')) $('swRepo').addEventListener('change', e => { w.repo = e.target.value; loadBranches(); });
  $('swGo').addEventListener('click', () => runStart());
  $('swNew').addEventListener('click', () => { w.showNew = !w.showNew; applyMode(); if (w.showNew) $('swName').focus(); });
  $('swName').addEventListener('keydown', e => { if (e.key === 'Enter') runStart(); });
  $('swExisting').addEventListener('click', e => { const b = e.target.closest('[data-co]'); if (b) runStart(b.dataset.co, true); });
  renderBranches();
}
function renderBranches() {
  const w = SW, box = $('swExisting');
  if (!w || !box) return;
  const b = w.branches, title = (w.repos.find(r => r.path === w.repo) || {}).title || '';
  if (!w.repo) box.innerHTML = '';
  else if (!b) box.innerHTML = '<div class="help"><span class="spin" style="display:inline-block;vertical-align:-2px;margin-right:6px"></span>Looking for branches…</div>';
  else if (b.error) box.innerHTML = `<div class="err">${esc(b.error)}</div>`;
  else {
    const list = issueBranches();
    box.innerHTML = list.length
      ? '<div class="xlist">' + list.map(x => {
        const cur = b.current === x.name;
        return `<div class="xrow"><span class="xname" title="${esc(x.name)}">⑂ ${esc(x.name)}</span>`
          + (x.local ? '<span class="tag">local</span>' : '') + x.remotes.map(r => `<span class="tag">${esc(r)}</span>`).join('')
          + (cur ? '<span class="tag on">checked out</span>' : '') + `<span class="mut xt">${rel(x.t)}</span>`
          + `<button class="btn${cur ? '' : ' primary'} xgo" data-co="${esc(x.name)}">${cur ? 'Open' : 'Check out'}</button></div>`;
      }).join('') + '</div>'
      : `<div class="help">None for ${esc(SW.issue.key)} in ${esc(title)} yet.</div>`;
    // the issue's branches first; the New branch form only when asked for (or when there are none)
    if (w.showNew === null) w.showNew = !list.length;
    // the suggested name is taken: suggest the next free one (name-2, name-3…) so New branch creates a new one
    if (!w.nameEdited) {
      const taken = new Set([...b.local.map(x => x.name), ...b.remote.map(x => x.name.slice(x.name.indexOf('/') + 1))]);
      const want = w.suggested || (w.suggested = w.branch);
      let name = want, n = 2;
      while (taken.has(name)) name = `${want}-${n++}`;
      w.branch = name;
      $('swName').value = name;
    }
    // "Start from": every branch of the repository, local first, newest first
    $('swBases').innerHTML = b.local.map(x => `<option value="${esc(x.name)}">${x.name === b.current ? 'checked out' : 'local'}</option>`).join('')
      + b.remote.map(x => `<option value="${esc(x.name)}">remote</option>`).join('');
  }
  updateStart();
}
function updateStart() {
  const w = SW;
  if (!w || !$('swGo')) return;
  const s = w.repo && status.get(w.repo), b = w.branches && !w.branches.error ? w.branches : null;
  const name = w.branch.trim(), base = w.base.trim();
  const exists = b && issueBranches().concat(b.local.map(x => ({ name: x.name }))).some(x => x.name === name);
  const known = !b || b.local.some(x => x.name === base) || b.remote.some(x => x.name === base);
  const viaRemote = b && b.local.some(x => x.name === base) && b.remote.some(x => x.name === `${b.remote_name}/${base}`);
  let note = '';
  if (exists) note = `<span class="ok">${esc(name)} already exists:</span> it's checked out instead of created.`;
  else if (base && !known) note = `<span class="warn">⚠ No branch "${esc(base)}" in this repository.</span> Pick one from the list.`;
  else if (viaRemote) note = `Starts from <code class="bn">${esc(b.remote_name)}/${esc(base)}</code>, the newest copy of ${esc(base)}.`;
  if (s && s.ok && s.dirty) note += `${note ? ' · ' : ''}⚠ ${s.dirty} uncommitted file${s.dirty == 1 ? '' : 's'} there come along (git refuses if they conflict).`;
  $('swNote').innerHTML = note;
  $('swGo').disabled = w.busy || !w.repo || !name || !base || (!exists && !known);
  $('swGo').textContent = w.busy ? 'Working…' : exists ? 'Check out & open' : 'Create branch & open';
  for (const el of document.querySelectorAll('.dbox input, .dbox select, .dbox [data-close], .dbox [data-co], #swNew')) el.disabled = w.busy;
  applyMode();
}
/** Existing branches only, or also the New branch form (after "+ New branch", or when there are none). */
function applyMode() {
  const w = SW;
  if (!w || !$('swGo')) return;
  const ready = w.branches && !w.branches.error, show = !!w.showNew || !!(w.branches && w.branches.error);
  const has = ready && issueBranches().length > 0;
  $('swNewRow').hidden = !show;
  $('swNoteRow').hidden = !show && !$('swErr').textContent;
  $('swGo').hidden = !show;
  $('swNew').hidden = !has;
  $('swNew').textContent = show ? 'Cancel new branch' : '+ New branch';
  $('swNew').classList.toggle('primary', !show);
}
/** Create the new branch, or (existing) check out one of the issue's branches; then the repository opens. */
async function runStart(existing, isCheckout) {
  const w = SW;
  if (!w || w.busy || (!isCheckout && $('swGo').disabled)) return;
  w.busy = dlgLocked = true;
  $('swErr').textContent = '';
  updateStart();
  const r = await api.jiraStart({
    repo: w.repo, project: w.issue.project, branch: isCheckout ? existing : w.branch.trim(),
    base: w.base.trim() || 'HEAD', fetch: isCheckout ? false : w.fetch,
  });
  w.busy = dlgLocked = false;
  if (!r || !r.ok) {
    $('swErr').textContent = (r && r.error) || 'Could not create the branch.';
    return updateStart();
  }
  closeDialog();
  toast((r.existed === 'remote' ? `Checked out ${r.branch} (tracking ${r.base})` : r.existed ? `Switched to ${r.branch}` : `Created ${r.branch} from ${r.base}`)
    + (r.fetchError ? ` (fetch failed: ${r.fetchError})` : ''));
  refresh();
}

// ------------------------------------------------------------------ clone

let CL = null;
const repoName = url => (url.trim().replace(/\/+$/, '').split(/[/:]/).pop() || '').replace(/\.git$/, '').replace(/[^\w.-]/g, '-');

async function openClone(pre) {
  const [st, def] = await Promise.all([api.integrations(), api.cloneDefaults()]);
  CL = { connected: st.github.connected, login: st.github.login, mode: st.github.connected ? 'github' : 'url', repos: null, reposError: '',
    sel: null, url: '', name: '', nameEdited: false, parent: def.parent, open: true, busy: false, error: '' };
  if (pre) Object.assign(CL, { mode: 'github', sel: pre, url: pre.cloneUrl, name: pre.name }); // from the GitHub view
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
  if ($('clConnect')) $('clConnect').addEventListener('click', () => openIntegrations(openClone, 'github'));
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

$('cloneBtn').addEventListener('click', () => openClone());
$('intSide').addEventListener('click', () => openIntegrations());
$('filter').addEventListener('input', render);
$('add').addEventListener('click', add);
$('add2').addEventListener('click', add);
// ------------------------------------------------------------------ setup checks (bottom bar)
// git / Python / WSL as this computer has them. The panel opens by itself when something needed
// is missing, once per set of problems (closing it marks them seen); the bar's button toggles it.
let ENV = null;
function renderEnv() {
  const b = $('envBtn');
  if (!ENV) { b.className = ''; $('envTxt').textContent = 'Checking setup…'; return; }
  if (ENV.error) {
    b.className = 'e-bad';
    $('envTxt').textContent = 'Setup check failed';
    $('envSum').textContent = ENV.error;
    $('envList').innerHTML = '';
    return;
  }
  const n = ENV.count, opt = ENV.checks.filter(c => !c.required && !c.ok).length;
  b.className = n ? 'e-bad' : 'e-ok';
  $('envTxt').innerHTML = n ? `<span class="n">${n}</span>setup ${n === 1 ? 'problem' : 'problems'}` : 'Setup OK';
  $('footVer').textContent = ENV.version ? 'evolve-graph ' + ENV.version : '';
  $('envSum').textContent = n ? `${n} needed ${n === 1 ? 'thing is' : 'things are'} missing.`
    : opt ? `Everything needed is here (${opt} optional missing).` : 'Everything evolve-graph needs is here.';
  $('envList').innerHTML = ENV.checks.map(c => {
    const cls = c.ok ? 'e-ok' : c.required ? 'e-bad' : 'e-opt';
    const fix = !c.ok && (c.fix || c.link)
      ? `<span class="fix">${esc(c.fix)}${c.link ? ` <a href="${esc(c.link)}" target="_blank">${esc(c.link.replace(/^https:\/\//, ''))}</a>` : ''}</span>` : '';
    return `<div class="erow ${cls}"><span class="ic">${c.ok ? '✓' : c.required ? '✕' : '!'}</span>`
      + `<span class="et">${esc(c.title)}${c.required ? '' : '<span class="tag">optional</span>'}</span><span>${esc(c.detail)}</span>${fix}</div>`;
  }).join('');
}
function setEnvOpen(open) {
  $('envPanel').hidden = !open;
  $('envBtn').setAttribute('aria-expanded', String(open));
  // closing marks these problems seen: the panel won't open by itself again until they change
  if (!open && ENV && !ENV.error && ENV.count && ENV.seen !== ENV.key) { ENV.seen = ENV.key; api.envSeen(ENV.key); }
}
async function loadEnv(fresh) {
  if (loadEnv.busy) return;
  loadEnv.busy = true;
  $('envRe').disabled = true;
  if (fresh) $('envSum').textContent = 'Checking…';
  try { ENV = await api.envCheck(fresh); } catch (e) { ENV = { error: String(e.message || e) }; }
  finally { loadEnv.busy = false; $('envRe').disabled = false; }
  if (!ENV) return;
  renderEnv();
  if (ENV.error) return;
  if (!ENV.count && ENV.seen) { ENV.seen = ''; api.envSeen(''); } // all fixed: a problem coming back shows again
  if (ENV.count && ENV.key !== ENV.seen && $('envPanel').hidden) setEnvOpen(true);
}
$('envBtn').addEventListener('click', () => setEnvOpen($('envPanel').hidden));
$('envX').addEventListener('click', () => setEnvOpen(false));
$('envRe').addEventListener('click', () => loadEnv(true));
// ------------------------------------------------------------------ updates (bottom bar)
// Only the installed app has them. A new version is downloaded in the background, then this offers
// the restart; ignored, it's installed when the app quits.
function renderUpd(u) {
  const b = $('updBtn'), st = u ? u.state : 'idle';
  const text = {
    checking: 'Checking for updates…', none: 'Up to date', error: u && `Update failed: ${u.error}`,
    downloading: u && `Downloading ${u.version}… ${u.percent}%`, ready: u && `Restart to update to ${u.version}`,
  }[st];
  b.hidden = !text;
  b.textContent = text || '';
  b.disabled = st !== 'ready';
  b.className = st === 'ready' ? 'ready' : st === 'error' ? 'bad' : '';
  b.title = st === 'ready' ? 'Closes evolve-graph, installs the new version and opens it again. Or keep working: it is installed when you quit.' : '';
}
api.onUpd(renderUpd);
api.updState().then(renderUpd);
$('updBtn').addEventListener('click', () => { $('updBtn').disabled = true; api.updRestart(); });

// main keeps repository views above the bar (and the panel while it's open)
new ResizeObserver(() => api.envInset(Math.ceil($('bottom').getBoundingClientRect().height))).observe($('bottom'));

api.onRefresh(refresh);
setView(VIEW);
// keep the cards current while Home is the thing being looked at
setInterval(() => { if (document.hasFocus()) refresh(); }, 60000);
refresh();
