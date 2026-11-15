// Sentry in the repository view. Desktop app only: window.sentryApi comes from its preload, and
// the main process holds the Sentry token and makes the calls (desktop/sentry.js). In a browser
// this module does nothing.
//
//   - a pill in the header: how many unresolved issues the repository's projects have (one or
//     several: a backend and a frontend can live in one repository)
//   - click it: the list in the drawer; click an issue: its stack trace, where each frame found
//     in this repository opens its file at that line in the editor
//   - Resolve / Resolve in next release / Ignore / Reopen
// Which projects a repository has is set in Home → Integrations → Sentry (by default the ones
// named like it, or starting with its name).

import './sentry-ui.js'; // GGSentry: the issue list and drawer, shared with Home

const G = globalThis.GGSentry;
const sapi = window.sentryApi || null;
const SN = {
  connected: false, projects: [], issues: [], error: '', at: 0, loading: false,
  panel: null, // the issue shown in the drawer: {issue, detail, error}
};
let C = null; // hooks into app.js: $, esc, toast, rel, showPanel, drawerBtns

const X_IC = '<svg class="ic" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
const ctx = () => ({ esc: C.esc, rel: C.rel });
const tools = extra => `<span class="sp"></span>${extra}${C.drawerBtns ? C.drawerBtns() : `<button class="ib" data-dact="close" title="Close (Esc)">${X_IC}</button>`}`;

export function initSentry(context) {
  if (!sapi) return;
  C = context;
  const pill = document.createElement('button');
  pill.id = 'spill';
  pill.className = 'spill';
  pill.hidden = true;
  document.querySelector('header .hl').appendChild(pill);
  pill.addEventListener('click', openList);
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', e => { const r = e.key === 'Enter' && e.target.closest && e.target.closest('.spanel .srow'); if (r) r.click(); });
  setInterval(() => { if (!document.hidden) sentryRefresh(); }, 120000); // new errors keep coming
}

/** After each load: the project's issues when a minute passed (main caches them a minute too). */
export async function sentryRefresh(fresh) {
  if (!sapi || !C || SN.loading) return;
  if (!fresh && SN.at && Date.now() - SN.at < 60000) return;
  SN.loading = true;
  try {
    const r = await sapi.issues(fresh);
    SN.at = Date.now();
    if (!r) return;
    if (r.notConnected) Object.assign(SN, { connected: false, projects: [], issues: [], error: '' });
    else if (r.ok) Object.assign(SN, { connected: true, projects: r.projects || [], issues: r.issues || [], error: '' });
    else SN.error = r.error || 'Could not load the issues.'; // offline, rate limit: keep what we had
  } catch { /* main process without these handlers: an older app */ } finally { SN.loading = false; }
  paint();
}

function paint() {
  const pill = C.$('#spill');
  if (pill) {
    pill.hidden = !SN.connected || !SN.projects.length;
    if (!pill.hidden) {
      const n = SN.issues.length, hot = SN.issues.filter(i => ['new', 'regressed', 'escalating'].includes(i.substatus)).length;
      pill.classList.toggle('zero', !n);
      pill.innerHTML = `${G.ICON}<b>${n >= 100 ? '100+' : n}</b><span>${n === 1 ? 'issue' : 'issues'}</span>`;
      pill.title = `Sentry: ${n} unresolved in ${SN.projects.map(p => p.slug).join(', ')}${hot ? ` (${hot} new or regressed)` : ''}${SN.error ? '\n' + SN.error : ''}\nClick for the list`;
    }
  }
  const list = C.$('#detail .spanel[data-view="list"]');
  if (list) list.outerHTML = listHtml();
}

// ------------------------------------------------------------------ the drawer: list, then one issue

function listHtml() {
  const esc = C.esc, ps = SN.projects;
  const reload = '<button class="ib" data-sreload="list" title="Reload from Sentry">↻</button>';
  // one list per project when the repository has several (backend, frontend…)
  const lists = ps.map(p => [p, SN.issues.filter(i => i.project.id === p.id)]);
  return `<div class="spanel" data-view="list"><div class="dhead"><span class="dkind">Sentry</span><b>${esc(ps.map(p => p.slug).join(' · '))}</b>${tools(reload)}</div><div class="tbody">`
    + (SN.error ? `<div class="err">${esc(SN.error)}</div>` : '')
    + (!ps.length ? '<div class="snone">No Sentry project for this repository (Home → Integrations → Sentry).</div>'
      : !SN.issues.length ? '<div class="snone">No unresolved issues. 🎉</div>'
        : ps.length === 1 ? `<div class="slist">${SN.issues.map(i => G.row(i, ctx(), { project: false })).join('')}</div>`
          : lists.map(([p, l]) => `<div class="sgroup">${esc(p.slug)}<span>${l.length}</span></div>`
            + (l.length ? `<div class="slist">${l.map(i => G.row(i, ctx(), { project: false })).join('')}</div>` : '<div class="snone">No unresolved issues.</div>')).join(''))
    + (ps.length ? '<div class="mut" style="font-size:12px">Which projects show here: Home → Integrations → Sentry.</div>' : '')
    + '</div></div>';
}
function openList() {
  SN.panel = null;
  C.showPanel(listHtml());
  sentryRefresh(); // if it's more than a minute old
}

function issueHtml() {
  const p = SN.panel, esc = C.esc, i = p.detail || p.issue;
  const extra = `<button class="ib" data-sreload="${esc(i.id)}" title="Reload from Sentry">↻</button>${G.openLink(i)}`;
  return `<div class="spanel" data-view="issue"><div class="dhead"><button class="ib sback" data-sback title="Back to the list">‹</button>`
    + `<span class="sdot ${esc(i.level)}"></span><span class="tkey">${esc(i.shortId)}</span>${tools(extra)}</div>`
    + `<div class="tbody">${G.body(p.issue, p.detail, ctx(), { error: p.error, repoTitle: 'this repository' })}</div></div>`;
}
function redrawIssue() {
  const box = C.$('#detail .spanel[data-view="issue"]');
  if (!box) return;
  const top = C.$('#detail').scrollTop;
  box.outerHTML = issueHtml();
  C.$('#detail').scrollTop = top;
}
async function openIssue(id, fresh) {
  const i = SN.issues.find(x => x.id === id) || (SN.panel && SN.panel.issue.id === id ? SN.panel.issue : null);
  if (!i) return;
  const p = SN.panel = { issue: i, detail: null, error: '' };
  if (fresh && C.$('#detail .spanel[data-view="issue"]')) redrawIssue(); else C.showPanel(issueHtml());
  const r = await sapi.issue(id, fresh);
  if (SN.panel !== p) return;
  if (r && r.ok) p.detail = r.issue;
  else p.error = (r && r.error) || (r && r.notConnected ? 'Sentry is not connected (Home → Integrations).' : 'Could not load the issue.');
  redrawIssue();
}

async function setStatus(btn) {
  const p = SN.panel, act = btn.dataset.sact;
  btn.disabled = true;
  let r;
  try { r = await sapi.setStatus(btn.dataset.sid, act); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) { btn.disabled = false; return C.toast('Sentry: ' + ((r && r.error) || 'could not change the issue.')); }
  if (p) {
    C.toast(`${p.issue.shortId}: ${G.DONE[act] || r.status}`);
    p.issue = { ...p.issue, status: r.status };
    if (p.detail) p.detail = { ...p.detail, status: r.status };
    if (SN.panel === p) redrawIssue();
  }
  sentryRefresh(true);
}

function onClick(e) {
  if (!sapi || !C || !e.target.closest('.spanel')) return;
  const f = e.target.closest('[data-sfile]');
  if (f) { e.preventDefault(); return window.gitGraph.openIn('editor', f.dataset.sfile, parseInt(f.dataset.sline, 10) || null); }
  if (e.target.closest('[data-sback]')) return openList();
  const rl = e.target.closest('[data-sreload]');
  if (rl) return rl.dataset.sreload === 'list' ? sentryRefresh(true) : openIssue(rl.dataset.sreload, true);
  const a = e.target.closest('button[data-sact]');
  if (a) return a.disabled ? null : setStatus(a);
  const row = e.target.closest('.srow');
  if (row) openIssue(row.dataset.sid);
}
