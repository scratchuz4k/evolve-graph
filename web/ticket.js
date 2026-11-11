// A Jira ticket, drawn the same way everywhere: Home's ticket drawer (desktop/home.js) and the
// repository view's drawer (web/jira.js). A plain script that sets globalThis.GGTicket, so Home
// loads it with <script src="../web/ticket.js"> and repository pages with import './ticket.js'.
//
// The page passes what differs between them: ctx = { esc, rel(seconds), avatar(name, id) } for
// drawing, and { transitions(key), transition(key, id), menu(x, y, items), menuOpen(), toast(msg),
// after(key) } for Move to…. Links to other tickets are <a class="tref" data-jopen="KEY">: each
// page opens them its own way. The status button is <button data-tmove="KEY">.
(function (g) {
  'use strict';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------------------------------------------------------------- Jira's HTML, made harmless

  // Description and comments: plain formatting only, no scripts, styles, images or attributes
  // except http(s) links (opened in the browser).
  const SAFE_TAGS = new Set(['P', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'INS', 'SUB', 'SUP', 'CODE', 'PRE', 'TT', 'UL', 'OL', 'LI', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV', 'HR']);
  const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'LINK', 'META', 'SVG', 'MATH', 'TEMPLATE']);
  function safeHtml(html, site) {
    // Rename every tag that could load or run something before the parser sees it (Chromium starts
    // loading an <img> even in a template, and fires its onerror: only the page's CSP stopped that).
    const neutral = String(html || '')
      .replace(/<[^>]*>/g, tag => tag.replace(/(\s)on([a-z]+\s*=)/gi, '$1data-x-on$2')) // no event handler attributes at all
      .replace(/<(img|image|source|track|input|link|meta|base|embed|frame)\b([^>]*)>/gi, '<gg-x-$1$2></gg-x-$1>') // void tags: close them
      .replace(/<(\/?)(picture|video|audio|iframe|frameset|object|applet|script|style|svg|math|template|noscript)\b/gi, '<$1gg-x-$2');
    const tpl = document.createElement('template');
    tpl.innerHTML = neutral;
    const doc = tpl.content.ownerDocument;
    const img = el => doc.createTextNode(el.getAttribute('alt') ? `[image: ${el.getAttribute('alt')}]` : '[image]');
    const walk = node => {
      for (const el of [...node.children]) {
        if (el.tagName === 'GG-X-IMG' || el.tagName === 'IMG') { el.replaceWith(img(el)); continue; }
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

  // ---------------------------------------------------------------- type icons, priority

  const TYPE_SVG = {
    bug: '<svg viewBox="0 0 16 16"><g fill="none" stroke="#e5493a" stroke-width="1.5" stroke-linecap="round"><ellipse cx="8" cy="9.2" rx="3.6" ry="4.6"/><path d="M8 4.6v9.2M5.8 3.2 6.7 4.8M10.2 3.2 9.3 4.8M4.4 7.5H2.2M4.4 10.5H2.2M11.6 7.5h2.2M11.6 10.5h2.2M5 13l-1.4 1.4M11 13l1.4 1.4"/></g></svg>',
    task: '<svg viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3" fill="#4bade8"/><path d="M4.5 8.2 7 10.6l4.6-5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    story: '<svg viewBox="0 0 16 16"><path d="M4 1.8h8v12.4L8 11l-4 3.2z" fill="none" stroke="#63ba3c" stroke-width="1.6" stroke-linejoin="round"/></svg>',
    epic: '<svg viewBox="0 0 16 16"><path d="M9.6 1.5 3.5 9h4.1l-1.2 5.5L12.5 7H8.4z" fill="none" stroke="#904ee2" stroke-width="1.5" stroke-linejoin="round"/></svg>',
    subtask: '<svg viewBox="0 0 16 16"><rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="none" stroke="#4bade8" stroke-width="1.5"/><rect x="5" y="5" width="6" height="6" rx="1" fill="#4bade8"/></svg>',
  };
  // Jira's type names as people's sites call them (English, Portuguese…), accents dropped
  const TYPE_KIND = { bug: 'bug', problema: 'bug', defeito: 'bug', erro: 'bug', incidente: 'bug', task: 'task', tarefa: 'task', story: 'story', historia: 'story', 'user story': 'story',
    'historia de usuario': 'story', epic: 'epic', epico: 'epic', subtask: 'subtask', 'sub-task': 'subtask', subtarefa: 'subtask', 'sub-tarefa': 'subtask' };
  function typeIcon(i) {
    const name = String(i.type || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const kind = TYPE_KIND[name] || (i.subtask ? 'subtask' : null);
    if (!name && !i.subtask) return '<span class="ticon" title=""></span>'; // not known yet (a parent / link before its details load)
    const svg = kind ? TYPE_SVG[kind]
      : `<svg viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3" fill="#8a909c"/><text x="8" y="11.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fff" font-family="system-ui,sans-serif">${esc((i.type || '?')[0].toUpperCase())}</text></svg>`;
    return `<span class="ticon" title="${esc(i.type)}">${svg}</span>`;
  }
  const PRIO = { highest: ['⇈', 'var(--del)'], high: ['↑', 'var(--del)'], medium: ['=', 'var(--warn, #e2b340)'], low: ['↓', 'var(--acc)'], lowest: ['⇊', 'var(--acc)'] };

  // ---------------------------------------------------------------- the ticket

  /** The status as a button: click for the issue's transitions (moveMenu). */
  const statusBtn = i => `<button class="ist ${esc(i.statusCat)}" data-tmove="${esc(i.key)}" title="Move to…">${esc(i.status)} ▾</button>`;
  /** Next to the key: status (Move to…), priority, and the sprint when the ticket was opened from one. */
  function head(i, opts = {}) {
    const [pg, pc] = PRIO[(i.priority || '').toLowerCase()] || ['', ''];
    return statusBtn(i)
      + (i.priority ? `<span class="thp" style="color:${pc}" title="Priority">${pg ? `<b>${pg}</b> ` : ''}${esc(i.priority)}</span>` : '')
      + (opts.sprint ? `<span class="thp mut" title="Sprint">◷ ${esc(opts.sprint)}</span>` : '');
  }
  /** The key, opening the ticket in Jira. */
  const keyLink = i => `<a class="tkey" href="${esc(i.url)}" target="_blank" title="Open in Jira">${esc(i.key)} ↗</a>`;
  /** Under the title: who, parent, labels / components / versions, dates. Each item says what it is on hover. */
  function meta(i, d, ctx) {
    const item = (title, v) => (v ? `<span class="tmi" title="${esc(title)}">${v}</span>` : '');
    const tags = (title, l) => (l && l.length ? item(title, l.map(x => `<span class="tag">${esc(x)}</span>`).join(' ')) : '');
    const date = (label, t) => (t ? item(`${label} ${new Date(t).toLocaleString()}`, `${label.toLowerCase()} ${ctx.rel(t / 1000)}`) : '');
    const x = d || i;
    return item('Assignee', i.assignee ? `${ctx.avatar(i.assignee.name, i.assignee.id)}${esc(i.assignee.name)}` : '<span class="mut">Unassigned</span>')
      + (x.reporter ? item('Reporter', `<span class="mut">by</span> ${esc(x.reporter.name)}`) : '')
      + (i.parent ? item(`Parent: ${i.parent.summary}`, `<span class="mut">in</span> <a href="#" class="tref" data-jopen="${esc(i.parent.key)}" data-sum="${esc(i.parent.summary)}">${esc(i.parent.key)}</a>`) : '')
      + tags('Labels', x.labels) + tags('Components', x.components) + tags('Fix versions', x.fixVersions)
      + date('Created', x.created) + date('Updated', x.updated || i.updated);
  }
  /** Placeholder while the details load. */
  const loading = () => '<div class="tsec"><h4>Description</h4><div class="skel" style="width:80%"></div><div class="skel" style="width:95%"></div><div class="skel" style="width:60%"></div></div>';
  /** Description, sub-tasks, linked issues, comments (d = the full ticket). */
  function sections(d, ctx) {
    const site = siteOf(d.url);
    const ref = x => `<div class="tlink"><span class="ist ${esc(x.statusCat)}">${esc(x.status)}</span><a href="#" class="tref" data-jopen="${esc(x.key)}" data-sum="${esc(x.summary)}">${esc(x.key)}</a><span class="tls">${esc(x.summary)}</span></div>`;
    const byLabel = new Map();
    for (const l of d.links || []) byLabel.set(l.label, [...(byLabel.get(l.label) || []), l]);
    const comments = d.comments || [];
    return `<div class="tsec"><h4>Description</h4>${d.descriptionHtml ? `<div class="rich">${safeHtml(d.descriptionHtml, site)}</div>` : '<div class="mut">No description.</div>'}</div>`
      + ((d.subtasks || []).length ? `<div class="tsec"><h4>Sub-tasks <span class="mut">${d.subtasks.length}</span></h4>${d.subtasks.map(ref).join('')}</div>` : '')
      + (byLabel.size ? `<div class="tsec"><h4>Linked issues</h4>${[...byLabel].map(([label, l]) => `<div class="tll">${esc(label)}</div>${l.map(ref).join('')}`).join('')}</div>` : '')
      + `<div class="tsec"><h4>Comments <span class="mut">${d.commentTotal || 0}</span></h4>`
      + (comments.length ? comments.map(c => `<div class="tcom"><div class="tch">${ctx.avatar(c.author, c.author)}<b>${esc(c.author)}</b>`
          + `<span class="mut" title="${new Date(c.created).toLocaleString()}">${ctx.rel(c.created / 1000)}</span></div><div class="rich">${safeHtml(c.html, site)}</div></div>`).join('')
        + (d.commentTotal > comments.length ? `<div class="tll"><a class="tref" href="${esc(d.url)}" target="_blank">${d.commentTotal - comments.length} older in Jira</a></div>` : '')
        : '<div class="mut">No comments.</div>')
      + '</div>';
  }

  // ---------------------------------------------------------------- Move to…

  /** The issue's transitions under its status button; picking one moves it, then ctx.after(key). */
  async function moveMenu(btn, key, ctx) {
    const b = btn.getBoundingClientRect(), x = b.left, y = b.bottom + 2, none = () => {};
    ctx.menu(x, y, [{ label: 'Loading transitions…', disabled: true, action: none }]);
    let r;
    try { r = await ctx.transitions(key); } catch { r = null; }
    if (!ctx.menuOpen()) return; // closed meanwhile
    if (!r || !r.ok) return ctx.menu(x, y, [{ label: (r && r.error) || 'Jira is not connected.', disabled: true, action: none }]);
    const items = r.transitions.map(t => ({
      label: t.name && t.to && t.name.toLowerCase() !== t.to.toLowerCase() ? `${t.name} → ${t.to}` : t.to || t.name,
      action: async () => {
        const m = await ctx.transition(key, t.id);
        if (!m || !m.ok) return ctx.toast(`Jira: couldn't move ${key}: ${(m && m.error) || 'not connected'}`);
        ctx.toast(`${key} moved to ${t.to || t.name}`);
        ctx.after(key);
      },
    }));
    ctx.menu(x, y, [
      { label: `${key} is ${btn.textContent.replace(/\s*▾\s*$/, '')}`, disabled: true, on: true, action: none }, { sep: true },
      ...(items.length ? items : [{ label: 'No transitions available', disabled: true, action: none }]),
    ]);
  }

  g.GGTicket = { esc, safeHtml, siteOf, typeIcon, PRIO, statusBtn, head, keyLink, meta, loading, sections, moveMenu };
})(globalThis);
