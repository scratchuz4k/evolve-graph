// A Sentry issue, drawn the same way everywhere: Home's Sentry view and issue drawer
// (desktop/home.js) and the repository view's drawer (web/sentry.js). A plain script that sets
// globalThis.GGSentry, so Home loads it with <script src="../web/sentry-ui.js"> and repository
// pages with import './sentry-ui.js'.
//
// The page passes ctx = { esc, rel(seconds) } for drawing. Clickable parts carry data attributes
// each page handles its own way:
//   <div class="srow" data-sid="ID">             an issue in a list (opens it)
//   <button data-sact="resolve" data-sid="ID">   resolve | resolveNext | ignore | unresolve
//   <a data-sfile="app/Http/X.php" data-sline>   a stack frame found in the repository (open in editor)
// Everything from Sentry is text: it is always escaped, never parsed as HTML.
(function (g) {
  'use strict';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = (ctx, t) => (t ? ctx.rel(t / 1000) : '');
  const httpUrl = u => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');

  const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'];
  const levelOf = l => (LEVELS.includes(l) ? l : 'error');
  const dot = i => `<span class="sdot ${levelOf(i.level)}" title="Level: ${esc(i.level || 'error')}"></span>`;
  // Sentry's substatus: what makes an issue worth a look now
  const SUB = { new: 'New', regressed: 'Regressed', escalating: 'Escalating' };
  const badge = i => (SUB[i.substatus] ? `<span class="sbadge ${esc(i.substatus)}">${SUB[i.substatus]}</span>` : '')
    + (i.unhandled ? '<span class="sbadge unhandled" title="Not caught by the app">Unhandled</span>' : '');
  const num = n => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : String(n || 0));

  /** Events in the last 24 hours, one bar per hour. */
  function spark(trend) {
    const t = (trend || []).slice(-24);
    if (!t.length) return '<span class="sspark"></span>';
    const max = Math.max(1, ...t), w = 3, gap = 1;
    const bars = t.map((v, k) => { const h = v ? Math.max(1.5, (v / max) * 16) : 0.75; return `<rect x="${k * (w + gap)}" y="${(16 - h).toFixed(2)}" width="${w}" height="${h.toFixed(2)}"/>`; }).join('');
    const total = t.reduce((a, b) => a + b, 0);
    return `<svg class="sspark" viewBox="0 0 ${t.length * (w + gap)} 16" preserveAspectRatio="none" role="img" aria-label="${total} events in the last 24 hours"><title>${total} events in the last 24 hours</title>${bars}</svg>`;
  }

  /** An issue in a list. opts.repo = the repository that shows its project (Home). */
  function row(i, ctx, opts = {}) {
    const repo = opts.repo ? `<span class="srepo" title="Shown in ${esc(opts.repo)}">⑂ ${esc(opts.repo)}</span>` : '';
    return `<div class="srow" data-sid="${esc(i.id)}" tabindex="0" title="Click for the stack trace">${dot(i)}`
      + '<div class="smain">'
      + `<div class="stitle"><b>${esc(i.type || i.title)}</b>${i.type && i.value ? `<span class="sval">${esc(i.value)}</span>` : ''}${badge(i)}</div>`
      + `<div class="ssub"><span class="sculprit">${esc(i.culprit)}</span></div>`
      + `<div class="smeta"><span class="sshort">${esc(i.shortId)}</span>`
      + (opts.project !== false && i.project.slug ? `<span>${esc(i.project.slug)}</span>` : '')
      + `<span title="Last seen ${new Date(i.lastSeen).toLocaleString()}">${ago(ctx, i.lastSeen)}</span>`
      + `<span class="mut" title="First seen ${new Date(i.firstSeen).toLocaleString()}">first ${ago(ctx, i.firstSeen)}</span>${repo}</div></div>`
      + `<div class="snums">${spark(i.trend)}<span title="${i.count} events"><b>${num(i.count)}</b> events</span><span title="${i.users} users">${num(i.users)} users</span></div></div>`;
  }

  // ---------------------------------------------------------------- the issue drawer

  const STATUS = { unresolved: 'Unresolved', resolved: 'Resolved', ignored: 'Ignored' };
  function actions(i) {
    const b = (act, label, title, cls = '') => `<button class="btn${cls}" data-sact="${act}" data-sid="${esc(i.id)}" title="${title}">${label}</button>`;
    return '<div class="sacts">' + (i.status === 'unresolved'
      ? b('resolve', 'Resolve', 'Mark it fixed; it comes back if it happens again', ' primary')
        + b('resolveNext', 'Resolve in next release', 'Fixed in the next release; comes back if it happens after that')
        + b('ignore', 'Ignore', 'Archive it: stops showing up as unresolved')
      : b('unresolve', 'Reopen', 'Mark it unresolved again'))
      + '</div>';
  }
  /** One stack frame: where (file:line, function), and its code when in the app. */
  function frame(f, top) {
    const where = `<span class="sfile">${esc(f.file || '?')}</span>${f.line ? `<span class="sln">:${f.line}</span>` : ''}`;
    const fn = f.fn ? `<span class="sfn">in ${esc(f.fn)}</span>` : '';
    const link = f.rel
      ? `<a href="#" class="sopen" data-sfile="${esc(f.rel)}" data-sline="${f.line || ''}" title="Open ${esc(f.rel)}${f.line ? ':' + f.line : ''} in the editor">${where}</a>`
      : `<span title="${f.inApp ? 'Not found in this repository' : 'Library code'}">${where}</span>`;
    const code = f.context && f.context.length && (f.inApp || top)
      ? '<pre class="sctx">' + f.context.map(([n, c]) => `<span class="${n === f.line ? 'hot' : ''}"><i>${n}</i>${esc(c)}</span>`).join('') + '</pre>'
      : '';
    return `<div class="sframe${f.inApp ? ' app' : ''}${code ? ' open' : ''}"><div class="sfl">${link}${fn}</div>${code}</div>`;
  }
  /** Frames newest first; runs of library frames fold into one "N library frames" line. */
  function frames(list) {
    let out = '', lib = [];
    const flush = () => {
      if (!lib.length) return;
      out += lib.length === 1 ? lib[0] : `<details class="slib"><summary>${lib.length} library frames</summary>${lib.join('')}</details>`;
      lib = [];
    };
    list.forEach((f, k) => {
      const h = frame(f, k === 0);
      if (f.inApp || k === 0) { flush(); out += h; } else lib.push(h);
    });
    flush();
    return out;
  }
  function exception(x) {
    const handled = x.handled === false ? '<span class="sbadge unhandled">Unhandled</span>' : x.handled ? '<span class="sbadge">Handled</span>' : '';
    return `<div class="sexc"><div class="sexh"><b>${esc(x.type || 'Exception')}</b>${handled}</div>`
      + (x.value ? `<div class="sexv">${esc(x.value)}</div>` : '')
      + (x.frames.length ? `<div class="sframes">${frames(x.frames)}</div>` : '<div class="mut">No stack trace.</div>')
      + '</div>';
  }
  const fmtTime = t => (t ? new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
  function crumbs(list) {
    if (!list.length) return '';
    return '<details class="tsec scr"><summary><h4>Breadcrumbs</h4><span class="mut">' + list.length + '</span></summary><table class="scrumbs">'
      + list.slice().reverse().map(b => `<tr><td class="mut">${fmtTime(b.at)}</td><td><span class="scat">${esc(b.category)}</span></td><td>${esc(b.message)}</td></tr>`).join('')
      + '</table></details>';
  }
  const loading = () => '<div class="tsec"><div class="skel" style="width:60%"></div><div class="skel" style="width:90%"></div><div class="skel" style="width:75%"></div></div>';

  /**
   * The drawer's body below its top bar. i = the issue from the list, d = its details
   * (sentry:issue, null while loading), opts = {error, repoTitle}.
   */
  function body(i, d, ctx, opts = {}) {
    const x = d || i, e = d && d.event;
    const rel = r => (r ? `<span class="tmi" title="Release">${esc(r.length > 14 && /^[0-9a-f]+$/.test(r) ? r.slice(0, 10) : r)}</span>` : '');
    let h = `<div class="stoph">${dot(x)}<span class="sstat ${esc(x.status)}">${STATUS[x.status] || esc(x.status)}</span>${badge(x)}</div>`
      + `<h3 class="tsum">${esc(x.type || x.title)}</h3>`
      + (x.value ? `<div class="sexv big">${esc(x.value)}</div>` : '')
      + `<div class="ssub"><span class="sculprit">${esc(x.culprit)}</span></div>`
      + '<div class="tline">'
      + `<span class="tmi"><b>${num(x.count)}</b> events</span><span class="tmi"><b>${num(x.users)}</b> users</span>`
      + `<span class="tmi" title="${new Date(x.firstSeen).toLocaleString()}">first ${ago(ctx, x.firstSeen)}</span>`
      + `<span class="tmi" title="${new Date(x.lastSeen).toLocaleString()}">last ${ago(ctx, x.lastSeen)}</span>`
      + (d && d.firstRelease ? `<span class="tmi mut">since</span>${rel(d.firstRelease)}` : '')
      + (e && e.environment ? `<span class="tag">${esc(e.environment)}</span>` : '')
      + '</div>' + actions(x)
      + (opts.error ? `<div class="err">${esc(opts.error)}</div>` : '');
    if (!d) return h + (opts.error ? '' : loading());
    if (!e) return h + '<div class="tsec"><div class="mut">No event details (the events may have expired).</div></div>';
    if (e.exceptions.length) {
      const found = e.exceptions.some(ex => ex.frames.some(f => f.rel));
      h += '<div class="tsec"><h4>Stack trace <span class="mut sev">latest event · ' + ago(ctx, e.date)
        + (opts.repoTitle ? (found ? ` · files open from ${esc(opts.repoTitle)}` : ` · no frame found in ${esc(opts.repoTitle)}`) : '')
        + '</span></h4>' + e.exceptions.map((ex, k) => (k ? '<div class="scaused">Caused by</div>' : '') + exception(ex)).join('') + '</div>';
    } else if (e.message) {
      h += `<div class="tsec"><h4>Message</h4><pre class="sctx">${esc(e.message)}</pre></div>`;
    }
    if (e.request) {
      const u = httpUrl(e.request.url);
      h += `<div class="tsec"><h4>Request</h4><div class="sreq"><b>${esc(e.request.method)}</b> ${u ? `<a href="${esc(u)}" target="_blank">${esc(u)}</a>` : esc(e.request.url)}</div></div>`;
    }
    h += crumbs(e.breadcrumbs);
    const tags = e.tags.filter(t => t.key !== 'environment');
    if (tags.length || e.user) {
      h += '<div class="tsec"><h4>Tags</h4><div class="stags">'
        + (e.user && (e.user.email || e.user.name || e.user.id) ? `<span class="stag"><i>user</i>${esc(e.user.email || e.user.name || e.user.id)}</span>` : '')
        + tags.map(t => `<span class="stag"><i>${esc(t.key)}</i>${esc(t.value)}</span>`).join('') + '</div></div>';
    }
    return h;
  }
  /** The Sentry link of the drawer's top bar. */
  const openLink = i => (httpUrl(i.url)
    ? `<a class="ib" href="${esc(i.url)}" target="_blank" title="Open ${esc(i.shortId)} in Sentry"><svg class="ic" viewBox="0 0 16 16"><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v4H2.5V4h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>`
    : '');
  const ICON = '<svg class="ic" viewBox="0 0 16 16"><path d="M8 1.8 14.6 13.5H1.4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.2v3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.5" r=".9" fill="currentColor"/></svg>';
  const DONE = { resolve: 'Resolved', resolveNext: 'Resolved in the next release', ignore: 'Ignored', unresolve: 'Reopened' };

  g.GGSentry = { esc, row, body, spark, openLink, ICON, DONE, num };
})(globalThis);
