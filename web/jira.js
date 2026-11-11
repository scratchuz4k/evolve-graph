// Jira in the repository view. Desktop app only: window.jiraApi comes from its preload, and the
// main process holds the Jira token and makes the calls (desktop/jira.js). In a browser this
// module does nothing.
//
//   - the checked-out branch's issue: a pill in the header and a card in the working tree panel,
//     both opening the full ticket in the drawer
//   - a status dot on each local branch whose name carries an issue key (one JQL search)
//   - the commit summary starts with "CPQ-571: " on such a branch
//   - Move to… (the issue's transitions), and the After Push move set in Home → Integrations → Jira

const japi = window.jiraApi || null;
const J = {
  connected: false, site: '', keys: {}, issues: {}, // keys: {branch: KEY}; issues: {KEY: issue}
  asked: '', at: 0, loading: false,
  panel: null, // the ticket shown in the drawer: {key, detail, error}
};
let C = null; // hooks into app.js: S, $, esc, toast, showMenu, rel, avatar, showPanel, updateCommitBox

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

// ------------------------------------------------------------------ sidebar dots

/** A dot on each local branch with an issue, coloured by status category. Call after the sidebar renders. */
export function jiraSidebar() {
  if (!japi || !C) return;
  for (const it of document.querySelectorAll('#side .sb-item[data-kind="branch"]')) {
    const k = J.keys[it.dataset.name], i = k && J.issues[k];
    let dot = it.querySelector('.jdot');
    if (!i) { if (dot) dot.remove(); continue; }
    if (!dot) {
      dot = document.createElement('span');
      it.querySelector('.nm').after(dot);
    }
    dot.className = 'jdot sb ' + i.statusCat;
    dot.title = `${i.key} · ${i.status}\n${i.summary}`;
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
const statusBtn = i => `<button class="ist ${C.esc(i.statusCat)} jmove" data-jmove="${C.esc(i.key)}" title="Move to…">${C.esc(i.status)} ▾</button>`;

/** The checked-out branch's issue, compact. Empty when there is none. */
export function jiraCard() {
  const i = japi && C && curIssue();
  if (!i) return '<div id="jcard" hidden></div>';
  return `<div id="jcard" class="jcard"><div class="jrow"><a href="#" class="jkey" data-jopen="${C.esc(i.key)}" title="Show the ticket">${C.esc(i.key)}</a>`
    + `${statusBtn(i)}<span class="sp"></span>${openLink(i)}</div>`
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
    J.issues[key] = { ...(J.issues[key] || {}), ...r.issue }; // newest status for the dots and the card
  } else p.error = (r && r.error) || (r && r.notConnected ? 'Jira is not connected (Home → Integrations).' : 'Could not load the ticket.');
  const box = C.$('#detail .jpanel');
  if (box && box.dataset.key === key) { box.outerHTML = panelBody(); paint(); }
}
function panelHtml() {
  const p = J.panel;
  return `<div class="dhead"><span class="dkind">Jira issue</span><code class="dsha">${C.esc(p.key)}</code>`
    + `<button class="ib" data-jreload="${C.esc(p.key)}" title="Reload from Jira">↻</button><span class="sp"></span>`
    + '<button class="ib" data-dact="close" title="Close (Esc)"><svg class="ic" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button></div>'
    + panelBody();
}
function panelBody() {
  const p = J.panel, esc = C.esc, i = p.detail || J.issues[p.key];
  if (!i) return `<div class="jpanel" data-key="${esc(p.key)}">${p.error ? `<div class="empty err">${esc(p.error)}</div>` : '<div class="empty">Loading…</div>'}</div>`;
  const d = p.detail, site = siteOf(i.url), when = t => (t ? `<span title="${new Date(t).toLocaleString()}">${C.rel(t / 1000)}</span>` : '');
  const item = (label, v) => (v ? `<div class="jkv"><span class="mut">${label}</span><span>${v}</span></div>` : '');
  const tags = l => (l && l.length ? l.map(x => `<span class="jtag">${esc(x)}</span>`).join(' ') : '');
  const ref = x => `<div class="jlink"><span class="ist ${esc(x.statusCat)}">${esc(x.status)}</span><a href="#" data-jopen="${esc(x.key)}">${esc(x.key)}</a><span class="jls">${esc(x.summary)}</span></div>`;
  let h = `<div class="jpanel" data-key="${esc(p.key)}"><div class="dsec"><div class="jrow">${statusBtn(i)}`
    + (i.priority ? `<span class="mut">${esc(i.priority)}</span>` : '') + `<span class="sp"></span>${openLink(i)}</div>`
    + `<div class="dsubj">${esc(i.summary)}</div>`
    + '<div class="jmeta">'
    + item('Assignee', i.assignee ? `${C.avatar(i.assignee.name, i.assignee.id)} ${esc(i.assignee.name)}` : '<span class="mut">Unassigned</span>')
    + item('Reporter', d && d.reporter ? esc(d.reporter.name) : '')
    + item('Type', esc(i.type))
    + item('Parent', i.parent ? `<a href="#" data-jopen="${esc(i.parent.key)}">${esc(i.parent.key)}</a> ${esc(i.parent.summary)}` : '')
    + item('Labels', d && tags(d.labels)) + item('Components', d && tags(d.components)) + item('Fix versions', d && tags(d.fixVersions))
    + item('Created', d && when(d.created)) + item('Updated', when(i.updated))
    + '</div>' + (p.error ? `<div class="err">${esc(p.error)}</div>` : '') + '</div>';
  if (!d) return h + (p.error ? '' : '<div class="empty">Loading the ticket…</div>') + '</div>';
  const byLabel = new Map();
  for (const l of d.links) byLabel.set(l.label, [...(byLabel.get(l.label) || []), l]);
  h += `<div class="dsec"><h4 class="jh">Description</h4>${d.descriptionHtml ? `<div class="rich">${safeHtml(d.descriptionHtml, site)}</div>` : '<div class="mut">No description.</div>'}</div>`;
  if (d.subtasks.length) h += `<div class="dsec"><h4 class="jh">Sub-tasks <span class="mut">${d.subtasks.length}</span></h4>${d.subtasks.map(ref).join('')}</div>`;
  if (d.links.length) h += `<div class="dsec"><h4 class="jh">Linked issues</h4>${[...byLabel].map(([label, l]) => `<div class="mut jll">${esc(label)}</div>${l.map(ref).join('')}`).join('')}</div>`;
  h += `<div class="dsec"><h4 class="jh">Comments <span class="mut">${d.commentTotal}</span></h4>`
    + (d.comments.length ? d.comments.map(c => `<div class="jcom"><div class="jrow">${C.avatar(c.author, c.author)}<b>${esc(c.author)}</b><span class="mut">${when(c.created)}</span></div><div class="rich">${safeHtml(c.html, site)}</div></div>`).join('')
      + (d.commentTotal > d.comments.length ? `<div><a href="${esc(d.url)}" target="_blank">${d.commentTotal - d.comments.length} older in Jira</a></div>` : '')
      : '<div class="mut">No comments.</div>')
    + '</div>';
  return h + '</div>';
}

// ------------------------------------------------------------------ Move to…

async function moveMenu(btn, key) {
  const b = btn.getBoundingClientRect(), x = b.left, y = b.bottom + 2;
  C.showMenu(x, y, [{ label: 'Loading transitions…', disabled: true, action: () => {} }]);
  const r = await japi.transitions(key);
  if (C.$('#ctx').hidden) return; // closed meanwhile
  if (!r || !r.ok) return C.showMenu(x, y, [{ label: (r && r.error) || 'Jira is not connected.', disabled: true, action: () => {} }]);
  const i = J.issues[key];
  const items = r.transitions.map(t => ({
    label: t.name && t.to && t.name.toLowerCase() !== t.to.toLowerCase() ? `${t.name} → ${t.to}` : t.to || t.name,
    action: () => doMove(key, t),
  }));
  C.showMenu(x, y, [
    { label: `${key} is ${i ? i.status : 'here'}`, disabled: true, on: true, action: () => {} }, { sep: true },
    ...(items.length ? items : [{ label: 'No transitions available', disabled: true, action: () => {} }]),
  ]);
}
async function doMove(key, t) {
  const r = await japi.transition(key, t.id);
  if (!r || !r.ok) return C.toast(`Jira: couldn't move ${key}: ${(r && r.error) || 'not connected'}`);
  C.toast(`${key} moved to ${t.to || t.name}`);
  await afterChange(key);
}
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
  const mv = e.target.closest('[data-jmove]');
  if (mv) { e.preventDefault(); e.stopPropagation(); return moveMenu(mv, mv.dataset.jmove); }
  const op = e.target.closest('[data-jopen]');
  if (op) { e.preventDefault(); return openIssue(op.dataset.jopen); }
  const rl = e.target.closest('[data-jreload]');
  if (rl) { e.preventDefault(); return openIssue(rl.dataset.jreload, true); }
}

// ------------------------------------------------------------------ Jira's HTML, made harmless

// Same rules as Home's ticket drawer (desktop/home.js): plain formatting only, no scripts, styles,
// images or attributes except http(s) links (opened in the browser).
const SAFE_TAGS = new Set(['P', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'INS', 'SUB', 'SUP', 'CODE', 'PRE', 'TT', 'UL', 'OL', 'LI', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV', 'HR']);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'LINK', 'META', 'SVG', 'MATH', 'TEMPLATE']);
export function safeHtml(html, site) {
  // rename every tag that could load or run something before the parser sees it
  const neutral = String(html || '')
    .replace(/<[^>]*>/g, tag => tag.replace(/(\s)on([a-z]+\s*=)/gi, '$1data-x-on$2'))
    .replace(/<(img|image|source|track|input|link|meta|base|embed|frame)\b([^>]*)>/gi, '<gg-x-$1$2></gg-x-$1>')
    .replace(/<(\/?)(picture|video|audio|iframe|frameset|object|applet|script|style|svg|math|template|noscript)\b/gi, '<$1gg-x-$2');
  const tpl = document.createElement('template');
  tpl.innerHTML = neutral;
  const doc = tpl.content.ownerDocument;
  const walk = node => {
    for (const el of [...node.children]) {
      if (el.tagName === 'GG-X-IMG' || el.tagName === 'IMG') { el.replaceWith(doc.createTextNode(el.getAttribute('alt') ? `[image: ${el.getAttribute('alt')}]` : '[image]')); continue; }
      if (DROP_TAGS.has(el.tagName) || el.tagName.startsWith('GG-X-')) { el.remove(); continue; }
      walk(el);
      if (!SAFE_TAGS.has(el.tagName)) { el.replaceWith(...el.childNodes); continue; }
      const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
      for (const a of [...el.attributes]) el.removeAttribute(a.name);
      if (el.tagName === 'A') {
        const url = href.startsWith('/') && site ? site + href : href;
        if (/^https?:\/\//i.test(url)) { el.setAttribute('href', url); el.setAttribute('target', '_blank'); }
      }
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}
const siteOf = url => (/^(https:\/\/[^/]+)/.exec(url || '') || [])[1] || '';
