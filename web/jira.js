// Jira in the repository view. Desktop app only: window.jiraApi comes from its preload, and the
// main process holds the Jira token and makes the calls (desktop/jira.js). In a browser this
// module does nothing.
//
//   - the checked-out branch's issue: a pill in the header and a card in the working tree panel,
//     both opening the full ticket in the drawer
//   - a status dot on each local branch whose name carries an issue key (one JQL search)
//   - the commit summary starts with "CPQ-571: " on such a branch
//   - Move to… (the issue's transitions), and the After Push move set in Home → Integrations → Jira

import './ticket.js'; // GGTicket: the ticket drawer, shared with Home

const T = globalThis.GGTicket;
const japi = window.jiraApi || null;
const J = {
  connected: false, site: '', keys: {}, issues: {}, // keys: {branch: KEY}; issues: {KEY: issue}
  asked: '', at: 0, loading: false,
  panel: null, // the ticket shown in the drawer: {key, detail, error}
};
let C = null; // hooks into app.js: S, $, esc, toast, showMenu, rel, avatar, showPanel, updateCommitBox, drawerBtns

const curKey = () => (C && C.S.state && C.S.state.branch ? J.keys[C.S.state.branch] || null : null);
/** The checked-out branch's issue, when Jira knows it. */
const curIssue = () => { const k = curKey(); return k ? J.issues[k] || null : null; };

export function initJira(ctx) {
  if (!japi) return;
  C = ctx;
  const pill = document.createElement('button');
  pill.id = 'jpill';
  pill.className = 'jpill';
  pill.hidden = true;
  document.querySelector('header .hl').appendChild(pill);
  pill.addEventListener('click', () => { const k = curKey(); if (k) openIssue(k); });
  document.addEventListener('click', onClick);
  // a prefilled summary: put the cursor after "CPQ-571: ", not over it
  document.addEventListener('focusin', e => {
    const el = e.target;
    if (el.id === 'csum' && C.S.draft.jiraKey && el.value === C.S.draft.jiraKey + ': ') setTimeout(() => el.setSelectionRange(el.value.length, el.value.length), 0);
  });
  setInterval(() => { if (!document.hidden) jiraRefresh(); }, 90000); // statuses change in Jira too
}

/** After each load: ask for the local branches' issues when the list changed or a minute passed. */
export async function jiraRefresh(fresh) {
  if (!japi || !C || !C.S.state || J.loading) return;
  const branches = C.S.refs.filter(r => r.type === 'branch').map(r => r.name), ask = branches.join('\n');
  if (!fresh && ask === J.asked && Date.now() - J.at < 60000) return;
  J.loading = true;
  try {
    const r = await japi.statuses(branches, fresh);
    J.asked = ask; J.at = Date.now();
    if (!r) return;
    J.connected = !r.notConnected;
    J.site = r.site || '';
    if (r.keys || r.notConnected) J.keys = r.keys || {};
    if (r.ok) J.issues = r.issues || {};
    else if (r.notConnected) J.issues = {};
    // on an error (offline, rate limit) keep what we had; the next refresh tries again
  } catch { /* main process without these handlers: an older app */ } finally { J.loading = false; }
  paint();
}

/** Show what we know everywhere it appears. */
function paint() {
  const i = curIssue(), pill = C.$('#jpill');
  if (pill) {
    pill.hidden = !i;
    if (i) {
      pill.innerHTML = `<span class="jdot ${C.esc(i.statusCat)}"></span><b>${C.esc(i.key)}</b><span class="jps">${C.esc(i.status)}</span>`;
      pill.title = `${i.key}: ${i.summary}\n${i.status}${i.assignee ? ' · ' + i.assignee.name : ''}\nClick for the ticket`;
    }
  }
  jiraSidebar();
  const card = C.$('#jcard');
  if (card) card.outerHTML = jiraCard();
  prefill();
}

// ------------------------------------------------------------------ sidebar: branch details

const TICKET_IC = '<svg class="ic" viewBox="0 0 16 16"><path d="M2.5 4.5h11V6.6a1.5 1.5 0 0 0 0 2.8v2.1h-11V9.4a1.5 1.5 0 0 0 0-2.8z M9.5 4.5v7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-dasharray="none"/></svg>';
/** A branch panel: its issue key (opens the ticket, where Move to… is), status, open in Jira. Call after the sidebar renders. */
export function jiraSidebar() {
  if (!japi || !C) return;
  const esc = C.esc;
  for (const box of document.querySelectorAll('.sb-more .sbm-jira')) {
    const f = box.parentElement.dataset.for, name = f.startsWith('branch:') ? f.slice(7) : null;
    const k = name && J.keys[name], i = k && J.issues[k];
    box.className = i ? 'sbm-jira sbm-row' : 'sbm-jira'; // the box itself is the row (separators between rows)
    box.innerHTML = !i ? '' : `<span class="sbm-ic" title="Jira issue">${TICKET_IC}</span><div class="sbm-v"><span class="sbm-j">`
      + `<a href="#" class="jkey" data-jopen="${esc(i.key)}" title="${esc(i.summary)}\nShow the ticket">${esc(i.key)}</a><span class="ist ${esc(i.statusCat)}" title="Status (change it in the ticket: click the key)">${esc(i.status)}</span>${openLink(i)}</span></div>`;
  }
}

// ------------------------------------------------------------------ commit summary

/** "CPQ-571: " in an empty summary on the issue's branch, once (deleting it is respected). */
export function jiraPrefill(d) {
  const i = curIssue(), dr = C && C.S.draft;
  if (!i || !dr || !d || !d.wip || d.op || d.readOnly || dr.summary || dr.amend || dr.jiraKey === i.key) return false;
  dr.summary = i.key + ': ';
  dr.jiraKey = i.key;
  return true;
}
function prefill() {
  const el = C.$('#csum');
  if (!el || !jiraPrefill(C.S.detail) || document.activeElement === el) return;
  el.value = C.S.draft.summary;
  C.updateCommitBox();
}
/** The summary is only the prefill (amend may still start from the previous message). */
export const jiraOnlyPrefix = dr => !!dr.jiraKey && dr.summary === dr.jiraKey + ': ';

// ------------------------------------------------------------------ card (working tree panel)

const openLink = i => `<a class="ib jgo" href="${C.esc(i.url)}" target="_blank" title="Open ${C.esc(i.key)} in Jira">`
  + '<svg class="ic" viewBox="0 0 16 16"><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v4H2.5V4h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>';

/** The checked-out branch's issue, compact. Empty when there is none. */
export function jiraCard() {
  const i = japi && C && curIssue();
  if (!i) return '<div id="jcard" hidden></div>';
  return `<div id="jcard" class="jcard"><div class="jrow"><a href="#" class="jkey" data-jopen="${C.esc(i.key)}" title="Show the ticket">${C.esc(i.key)}</a>`
    + `${T.statusBtn(i)}<span class="sp"></span>${openLink(i)}</div>`
    + `<a href="#" class="jsum" data-jopen="${C.esc(i.key)}" title="Show the ticket">${C.esc(i.summary)}</a>`
    + `<div class="jrow mut">${i.assignee ? `${C.avatar(i.assignee.name, i.assignee.id)}<span>${C.esc(i.assignee.name)}</span>` : '<span>Unassigned</span>'}`
    + `${i.type ? `<span>· ${C.esc(i.type)}</span>` : ''}</div></div>`;
}

// ------------------------------------------------------------------ the full ticket, in the drawer

async function openIssue(key, fresh) {
  J.panel = { key, detail: null, error: '' };
  C.showPanel(panelHtml());
  const p = J.panel, r = await japi.issue(key, fresh);
  if (J.panel !== p) return;
  if (r && r.ok) {
    p.detail = r.issue;
    J.issues[key] = { ...(J.issues[key] || {}), ...r.issue }; // newest status for the card and the branch panel
  } else p.error = (r && r.error) || (r && r.notConnected ? 'Jira is not connected (Home → Integrations).' : 'Could not load the ticket.');
  const box = C.$('#detail .jpanel');
  if (box && box.dataset.key === key) { box.outerHTML = panelHtml(); paint(); }
}

// The same drawer as Home's (web/ticket.js): type, key, status (Move to…), priority on top; the
// title; who / parent / tags / dates; description, sub-tasks, linked issues, comments.
const X_IC = '<svg class="ic" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
const draw = () => ({ esc: C.esc, rel: C.rel, avatar: C.avatar });
function panelHtml() {
  const p = J.panel, esc = C.esc, i = p.detail || J.issues[p.key];
  const tools = `<span class="sp"></span><button class="ib" data-jreload="${esc(p.key)}" title="Reload from Jira">↻</button>${C.drawerBtns ? C.drawerBtns() : `<button class="ib" data-dact="close" title="Close (Esc)">${X_IC}</button>`}`;
  if (!i) {
    return `<div class="jpanel" data-key="${esc(p.key)}"><div class="dhead"><span class="tkey">${esc(p.key)}</span>${tools}</div>`
      + `<div class="tbody">${p.error ? `<div class="err">${esc(p.error)}</div>` : T.loading()}</div></div>`;
  }
  const d = p.detail;
  return `<div class="jpanel" data-key="${esc(p.key)}"><div class="dhead">${T.typeIcon(i)}${T.keyLink(i)}<span class="thead">${T.head(i)}</span>${tools}</div>`
    + `<div class="tbody"><h3 class="tsum">${esc(i.summary)}</h3><div class="tline">${T.meta(i, d, draw())}</div>`
    + (p.error ? `<div class="err">${esc(p.error)}</div>` : '')
    + (d ? T.sections(d, draw()) : p.error ? '' : T.loading())
    + '</div></div>';
}

// ------------------------------------------------------------------ Move to…

const moveCtx = () => ({
  transitions: key => japi.transitions(key),
  transition: (key, id) => japi.transition(key, id),
  menu: C.showMenu, menuOpen: () => !C.$('#ctx').hidden, toast: C.toast, after: afterChange,
});
async function afterChange(key) {
  await jiraRefresh(true);
  if (J.panel && J.panel.key === key && C.$('#detail .jpanel')) openIssue(key, true);
}

/** After a successful push of `branch`: the move set in Integrations (nothing when it's off). */
export async function jiraAfterPush(branch) {
  if (!japi || !branch) return;
  let r;
  try { r = await japi.afterPush(branch); } catch { return; }
  if (!r || r.skipped || r.notConnected) return;
  if (!r.ok) return C.toast(`Pushed. Jira: couldn't move the issue: ${r.error}`);
  C.toast(r.moved ? `Pushed. ${r.key} moved to ${r.to} (was ${r.from})` : `Pushed. Jira: ${r.reason}`);
  if (r.moved) afterChange(r.key);
}

function onClick(e) {
  const mv = e.target.closest('[data-tmove]');
  if (mv) { e.preventDefault(); e.stopPropagation(); return T.moveMenu(mv, mv.dataset.tmove, moveCtx()); }
  const op = e.target.closest('[data-jopen]');
  if (op) { e.preventDefault(); return openIssue(op.dataset.jopen); }
  const rl = e.target.closest('[data-jreload]');
  if (rl) { e.preventDefault(); return openIssue(rl.dataset.jreload, true); }
}
