// GitHub CI status (desktop app): a dot per commit in the graph and per branch in the sidebar,
// and the list of checks when you hover or click a dot, and in the commit drawer.
// The main process asks GitHub (the token never reaches this page). Without GitHub connected,
// or for a repository whose remote isn't on GitHub, nothing shows and nothing is asked.
const api = typeof window !== 'undefined' ? window.gitGraphCi : null; // null outside the desktop app (and in tests)
const RECENT = 50, TIPS = 60, TICK = 45000;
const LABEL = { failure: 'failing', pending: 'running', success: 'passed', neutral: 'skipped / neutral' };
const C = {
  data: new Map(), // sha -> {state, counts, checks}
  want: [], extra: [], // recent commits + branch tips; commits opened in the drawer
  repo: null, off: !api, error: '', busy: false, again: false, last: 0, deb: 0,
  get: null, // {commitAt(i), detail()} from app.js
  pop: null, popSha: null, pinned: false, hoverT: 0, hideT: 0,
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = q => document.querySelector(q);

/** How long something took: 45s, 3m 05s, 1h 12m. */
export function ciDuration(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}
/** "2 failing, 1 running, 5 passed" */
export function ciSummary(r) {
  if (!r || !r.counts) return '';
  return ['failure', 'pending', 'success', 'neutral'].filter(k => r.counts[k]).map(k => `${r.counts[k]} ${LABEL[k]}`).join(', ');
}
const dot = (state, sha) => `<span class="ci-dot ci-${state}"${sha ? ` data-ci="${sha}"` : ''}></span>`;
const safeUrl = u => { try { return /^https?:$/.test(new URL(u).protocol) ? u : ''; } catch { return ''; } };

function itemHtml(c) {
  const url = safeUrl(c.url), tag = url ? 'a' : 'div';
  const time = c.state === 'pending' ? (c.started ? 'running ' + ciDuration(Date.now() - c.started) : '') : ciDuration(c.duration);
  const tip = [c.name, c.label, c.app, url ? 'Open on ' + new URL(url).host : ''].filter(Boolean).join('\n');
  return `<${tag} class="ci-it"${url ? ` href="${esc(url)}" target="_blank" rel="noopener noreferrer"` : ''} title="${esc(tip)}">${dot(c.state)}`
    + `<span class="ci-nm">${esc(c.name)}</span><span class="ci-lb mut">${esc(c.label)}</span><span class="ci-tm mut">${esc(time)}</span></${tag}>`;
}
const listHtml = r => `<div class="ci-list">${r.checks.map(itemHtml).join('')}</div>`;

// ------------------------------------------------------------------ asking the main process

/** Which commits to ask about: the newest rows and the branch tips (not the whole history). */
export function ciWatch(refs, commits) {
  if (C.off && !api) return;
  const want = [];
  for (const c of commits) { if (!c.wip) want.push(c.h); if (want.length >= RECENT) break; }
  const tips = [...refs.filter(r => r.type === 'branch'), ...refs.filter(r => r.type === 'remote')].map(r => r.target);
  C.want = [...new Set([...want, ...tips.slice(0, TIPS)])];
  clearTimeout(C.deb);
  C.deb = setTimeout(refresh, 600); // a repository change reloads several times in a row
}
// finished results are kept for the session; running ones and "nothing yet" are asked again
const stale = h => { const r = C.data.get(h); return !r || r.state === 'pending' || !r.state; };
async function refresh() {
  if (!api || document.hidden) return;
  if (C.busy) { C.again = true; return; }
  const ask = [...new Set([...C.extra, ...C.want])].filter(stale);
  if (!ask.length) return;
  C.busy = true;
  C.last = Date.now();
  try {
    const res = await api.status(ask);
    if (!res) return;
    if (res.off) { // GitHub not connected, or not a GitHub repository
      C.off = true; C.repo = null; C.error = '';
      if (C.data.size) { C.data.clear(); redraw(); }
      return;
    }
    C.off = false;
    if (!res.ok) { C.error = res.error || 'GitHub checks could not be read.'; redraw('detail'); return; }
    C.repo = res.repo; C.error = '';
    for (const [h, r] of Object.entries(res.results || {})) C.data.set(h, r);
    redraw();
  } catch { /* main process without CI support: stay quiet */ } finally {
    C.busy = false;
    if (C.again) { C.again = false; setTimeout(refresh, 0); }
  }
}

// ------------------------------------------------------------------ drawing

/** Put dots on what is in the DOM now: 'rows' (graph), 'side' (branches), 'detail' (drawer), or all. */
export function ciDecorate(what) {
  if (!C.get || !api) return;
  if (!what || what === 'rows') {
    for (const row of document.querySelectorAll('#rows .row[data-i]:not(.wip)')) {
      const c = C.get.commitAt(+row.dataset.i), msg = row.querySelector('.msg');
      if (!c || !msg) continue;
      const r = C.data.get(c.h), old = msg.querySelector(':scope > .ci-dot');
      if (old) old.remove();
      if (r && r.state) msg.insertAdjacentHTML('afterbegin', dot(r.state, c.h));
    }
  }
  if (!what || what === 'side') {
    for (const it of document.querySelectorAll('#side .sb-item[data-kind="branch"], #side .sb-item[data-kind="remote"]')) {
      const h = it.dataset.t, r = C.data.get(h), old = it.querySelector(':scope > .ci-dot');
      if (old) old.remove();
      if (r && r.state) it.querySelector('.ab').insertAdjacentHTML('beforebegin', dot(r.state, h));
    }
  }
  if (!what || what === 'detail') decorateDetail();
  if (C.popSha && C.pop && !C.pop.hidden) fillPop(C.popSha);
}
const redraw = what => ciDecorate(what);

function decorateDetail() {
  const d = C.get.detail(), box = $('#detail');
  const old = box.querySelector('.dci');
  if (old) old.remove();
  if (!d || d.wip || !d.h || C.off) return;
  const r = C.data.get(d.h);
  if (!r && !C.extra.includes(d.h)) { // a commit further down: ask for it too
    C.extra = [d.h, ...C.extra].slice(0, 20);
    refresh();
  }
  const meta = box.querySelector('.dmeta');
  if (!meta || !C.repo) return; // not known yet to be a GitHub repository
  let inner;
  if (r && r.state) inner = `<div class="ci-head">${dot(r.state)}<b>Checks</b><span class="mut">${esc(ciSummary(r))}</span></div>` + listHtml(r);
  else if (r) return; // no checks for this commit: nothing to show
  else if (C.error) inner = `<div class="ci-head"><b>Checks</b><span class="err">${esc(C.error)}</span></div>`;
  else inner = '<div class="ci-head"><b>Checks</b><span class="mut">Loading…</span></div>';
  meta.insertAdjacentHTML('afterend', `<div class="dsec dci">${inner}</div>`);
}

// ------------------------------------------------------------------ hover / click popover

function fillPop(sha) {
  const r = C.data.get(sha);
  if (!r || !r.state) return hidePop();
  C.pop.innerHTML = `<div class="ci-head">${dot(r.state)}<b>${esc(C.repo || 'Checks')}</b><code class="mut">${sha.slice(0, 7)}</code>`
    + `<span class="sp"></span><span class="mut">${esc(ciSummary(r))}</span></div>` + listHtml(r);
}
function showPop(el, pin) {
  const sha = el.dataset.ci;
  if (!C.pop) {
    C.pop = document.createElement('div');
    C.pop.id = 'cipop';
    C.pop.hidden = true;
    C.pop.addEventListener('mouseenter', () => clearTimeout(C.hideT));
    C.pop.addEventListener('mouseleave', () => { if (!C.pinned) C.hideT = setTimeout(hidePop, 250); });
    document.body.appendChild(C.pop);
  }
  C.popSha = sha;
  C.pinned = !!pin;
  fillPop(sha);
  if (C.popSha !== sha) return;
  C.pop.hidden = false;
  const b = el.getBoundingClientRect(), w = C.pop.offsetWidth, h = C.pop.offsetHeight;
  const left = Math.max(8, Math.min(b.left - 12, innerWidth - w - 8));
  const top = b.bottom + 6 + h < innerHeight - 8 ? b.bottom + 6 : Math.max(8, b.top - 6 - h);
  C.pop.style.left = left + 'px';
  C.pop.style.top = top + 'px';
}
function hidePop() {
  clearTimeout(C.hoverT); clearTimeout(C.hideT);
  if (C.pop) C.pop.hidden = true;
  C.popSha = null; C.pinned = false;
}

// ------------------------------------------------------------------ setup

/** get: {commitAt(i) -> commit, detail() -> the drawer's commit}. */
export function ciInit(get) {
  C.get = get;
  if (!api) return;
  // a click on a dot opens its list (and doesn't select the row / jump to the branch)
  document.addEventListener('click', e => {
    const d = e.target.closest && e.target.closest('.ci-dot[data-ci]');
    if (d) { e.stopPropagation(); e.preventDefault(); return showPop(d, true); }
    if (C.pop && !C.pop.hidden && !e.target.closest('#cipop')) hidePop();
  }, true);
  document.addEventListener('dblclick', e => { if (e.target.closest && e.target.closest('.ci-dot[data-ci]')) e.stopPropagation(); }, true);
  document.addEventListener('mouseover', e => {
    const d = e.target.closest && e.target.closest('.ci-dot[data-ci]');
    if (!d || C.pinned) return;
    clearTimeout(C.hideT); clearTimeout(C.hoverT);
    C.hoverT = setTimeout(() => showPop(d, false), 200);
  });
  document.addEventListener('mouseout', e => {
    const d = e.target.closest && e.target.closest('.ci-dot[data-ci]');
    if (!d || C.pinned) return;
    clearTimeout(C.hoverT);
    C.hideT = setTimeout(hidePop, 250);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && C.pop && !C.pop.hidden) { e.stopPropagation(); hidePop(); }
  }, true);
  for (const el of ['#vp', '#side']) $(el).addEventListener('scroll', hidePop); // it would float away from its dot
  // running checks: ask again about every 45 s while the window is visible
  setInterval(refresh, TICK);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - C.last > TICK) refresh(); });
}
