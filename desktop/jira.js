'use strict';
/*
 * Jira Cloud for the integrations. Runs in the main process only; pages never see the token.
 *
 * Connects with your Atlassian account email + an API token (id.atlassian.com → Security →
 * API tokens): it sees exactly what you see in Jira, and needs no admin approval.
 */

const DEFAULT_TEMPLATE = '{key}-{Summary}';
const DEFAULT_MAX = 60;

/** "acme", "acme.atlassian.net" or a pasted Jira URL → "https://acme.atlassian.net". */
function normalizeSite(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Enter your Jira site, e.g. acme.atlassian.net.');
  if (/^[\w-]+$/.test(s)) s += '.atlassian.net';
  if (!/^[a-z]+:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new Error(`"${input}" is not a Jira site address.`); }
  if (u.protocol !== 'https:') throw new Error('The Jira site must use https.');
  return 'https://' + u.host.toLowerCase();
}

async function call({ site, email, token }, pathname, { method = 'GET', body, fetchImpl = fetch } = {}) {
  let r;
  try {
    r = await fetchImpl(site + pathname, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'),
        Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`Can't reach ${site} (${e.cause && e.cause.code || e.message}).`);
  }
  if (r.status === 401) throw new Error("Jira didn't accept that email and API token (wrong, expired or revoked).");
  if (r.status === 403) throw new Error('Jira refused access (403). Your account may not have access to this site.');
  if (r.status === 404) throw new Error(`No Jira at ${site} (404). Check the site address.`);
  if (r.status === 429) throw new Error('Jira rate limit reached. Try again in a minute.');
  if (!r.ok) {
    let msg = '';
    try { const j = await r.json(); msg = (j.errorMessages || []).join(' ') || Object.values(j.errors || {}).join(' '); } catch { /* not JSON */ }
    throw new Error(`Jira answered ${r.status} ${r.statusText}${msg ? ': ' + msg : ''}.`);
  }
  if (r.status === 204) return null; // e.g. a transition applied
  return r.json();
}

/** The account the credentials belong to. */
async function whoami(creds, fetchImpl) {
  const u = await call(creds, '/rest/api/3/myself', { fetchImpl });
  return { accountId: u.accountId, name: u.displayName || u.emailAddress || creds.email };
}

const MY_ISSUES_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';
const FIELDS = ['summary', 'status', 'priority', 'issuetype', 'updated', 'project', 'parent', 'assignee'];

/** A Jira issue as the pages use it. */
function mapIssue(creds, i) {
  const f = i.fields || {};
  return {
    key: i.key,
    summary: f.summary || '',
    status: f.status ? f.status.name : '',
    statusCat: f.status && f.status.statusCategory ? f.status.statusCategory.key : 'new', // new | indeterminate | done
    priority: f.priority ? f.priority.name : '',
    type: f.issuetype ? f.issuetype.name : '',
    subtask: !!(f.issuetype && f.issuetype.subtask),
    project: f.project ? f.project.key : i.key.split('-')[0],
    projectName: f.project ? f.project.name : '',
    parent: f.parent ? { key: f.parent.key, summary: (f.parent.fields && f.parent.fields.summary) || '' } : null,
    assignee: f.assignee ? { name: f.assignee.displayName || '', id: f.assignee.accountId || '' } : null,
    updated: f.updated ? Date.parse(f.updated) : 0,
    url: `${creds.site}/browse/${i.key}`,
  };
}

/** Open issues assigned to you, most recently updated first (up to 100). */
async function myIssues(creds, fetchImpl) {
  const res = await call(creds, '/rest/api/3/search/jql', {
    method: 'POST', fetchImpl, body: { jql: MY_ISSUES_JQL, maxResults: 100, fields: FIELDS },
  });
  return (res.issues || []).map(i => mapIssue(creds, i));
}

const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
const person = p => (p ? { name: p.displayName || '', id: p.accountId || '' } : null);
const brief = i => ({
  key: i.key, summary: (i.fields && i.fields.summary) || '',
  status: i.fields && i.fields.status ? i.fields.status.name : '',
  statusCat: i.fields && i.fields.status && i.fields.status.statusCategory ? i.fields.status.statusCategory.key : 'new',
  type: i.fields && i.fields.issuetype ? i.fields.issuetype.name : '',
});

/**
 * Everything the ticket drawer shows. Description and comments come as Jira's own HTML
 * (renderedFields); the page sanitizes it before showing it.
 */
async function issueDetail(creds, key, fetchImpl) {
  if (!KEY_RE.test(String(key))) throw new Error(`"${key}" is not an issue key.`);
  const fields = [...FIELDS, 'description', 'reporter', 'labels', 'components', 'fixVersions', 'created', 'subtasks', 'issuelinks', 'comment'];
  const r = await call(creds, `/rest/api/3/issue/${key}?fields=${fields.join(',')}&expand=renderedFields`, { fetchImpl });
  const f = r.fields || {}, rf = r.renderedFields || {};
  const comments = (f.comment && f.comment.comments) || [], rendered = (rf.comment && rf.comment.comments) || [];
  return {
    ...mapIssue(creds, r),
    reporter: person(f.reporter),
    labels: f.labels || [],
    components: (f.components || []).map(c => c.name),
    fixVersions: (f.fixVersions || []).map(v => v.name),
    created: f.created ? Date.parse(f.created) : 0,
    descriptionHtml: rf.description || '',
    subtasks: (f.subtasks || []).map(brief),
    links: (f.issuelinks || []).map(l => {
      const out = !!l.outwardIssue, other = l.outwardIssue || l.inwardIssue;
      return other ? { label: l.type ? (out ? l.type.outward : l.type.inward) : 'relates to', ...brief(other) } : null;
    }).filter(Boolean),
    // newest first, up to 10
    comments: comments.map((c, k) => ({
      author: c.author ? c.author.displayName : '', created: c.created ? Date.parse(c.created) : 0,
      html: (rendered[k] && rendered[k].body) || '',
    })).reverse().slice(0, 10),
    commentTotal: (f.comment && f.comment.total) || comments.length,
  };
}

/** Every page of an Agile API list (`values` or `issues`), up to `max` items. */
async function paged(creds, pathname, key, fetchImpl, max = 500) {
  const out = [];
  for (let startAt = 0; out.length < max;) {
    const sep = pathname.includes('?') ? '&' : '?';
    const r = await call(creds, `${pathname}${sep}startAt=${startAt}&maxResults=100`, { fetchImpl });
    const items = r[key] || [];
    out.push(...items);
    startAt += items.length;
    if (!items.length || r.isLast || (r.total !== undefined && startAt >= r.total)) break;
  }
  return out.slice(0, max);
}

/** Boards you can see (Jira Software): [{id, name, type: scrum | kanban, project}]. */
async function boards(creds, fetchImpl) {
  const list = await paged(creds, '/rest/agile/1.0/board', 'values', fetchImpl, 300);
  return list.map(b => ({
    id: b.id, name: b.name, type: b.type,
    project: b.location ? b.location.projectKey || '' : '',
    projectName: b.location ? b.location.projectName || b.location.displayName || '' : '',
  }));
}

/**
 * A board's backlog view: its active and future sprints with their issues, then the backlog.
 * Kanban boards have no sprints: just the backlog (the board's issues not done).
 */
async function boardBacklog(creds, boardId, fetchImpl) {
  const id = Number(boardId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Choose a board.');
  const q = `fields=${FIELDS.join(',')}`;
  let sprints = [];
  try {
    sprints = await paged(creds, `/rest/agile/1.0/board/${id}/sprint?state=active,future`, 'values', fetchImpl, 50);
  } catch (e) {
    if (!/\b400\b/.test(e.message)) throw e; // kanban: "The board does not support sprints"
  }
  const order = { active: 0, future: 1 };
  sprints.sort((a, b) => (order[a.state] - order[b.state]) || (Date.parse(a.startDate || 0) - Date.parse(b.startDate || 0)) || a.id - b.id);
  const withIssues = await Promise.all(sprints.map(async s => ({
    id: s.id, name: s.name, state: s.state, goal: s.goal || '',
    start: s.startDate ? Date.parse(s.startDate) : 0, end: s.endDate ? Date.parse(s.endDate) : 0,
    issues: (await paged(creds, `/rest/agile/1.0/board/${id}/sprint/${s.id}/issue?${q}`, 'issues', fetchImpl, 500)).map(i => mapIssue(creds, i)),
  })));
  const backlog = (await paged(creds, `/rest/agile/1.0/board/${id}/backlog?${q}`, 'issues', fetchImpl, 500)).map(i => mapIssue(creds, i));
  return { sprints: withIssues, backlog };
}

/** Words of a text as branch-safe ASCII ("Preço do item" → ["Preco", "do", "item"]). */
const words = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .split(/[^A-Za-z0-9]+/).filter(Boolean);

/**
 * Branch name for an issue from a template. Placeholders:
 *   {key} CPQ-571   {Summary} Display-Cost-Price (summary as written)   {summary} display-cost-price
 *   {type} bug / story / task   {project} CPQ
 * The result is cut to `max` characters (at a word boundary when possible) and cleaned so git
 * accepts it.
 */
function branchName(issue, template = DEFAULT_TEMPLATE, max = DEFAULT_MAX) {
  const w = words(issue.summary);
  const vals = {
    key: issue.key, project: issue.project || String(issue.key).split('-')[0],
    Summary: w.join('-'), summary: w.join('-').toLowerCase(), type: words(issue.type).join('-').toLowerCase(),
  };
  let s = String(template || DEFAULT_TEMPLATE).replace(/\{(key|project|Summary|summary|type)\}/g, (_, k) => vals[k]);
  s = s.replace(/[\s~^:?*[\\\]@{}]+/g, '-')   // characters git refuses
    .replace(/\.{2,}/g, '.').replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-')
    .split('/').map(p => p.replace(/^[.-]+/, '').replace(/(\.lock)+$/i, '').replace(/[.-]+$/, '')).filter(Boolean).join('/');
  max = Number(max) > 0 ? Math.max(10, Number(max)) : 0;
  if (max && s.length > max) {
    const cut = s.slice(0, max), at = cut.lastIndexOf('-');
    s = (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[./-]+$/, '');
  }
  return s || String(issue.key);
}

/**
 * The issue key a branch name carries ("feature/CPQ-571-fix-total" → "CPQ-571"), or null.
 * Keys are matched as branchName() writes them: uppercase project key, not glued to other
 * letters or digits. The first key wins.
 */
function keyFromBranch(branch) {
  const m = /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9_]*-[1-9]\d*)(?![0-9])/.exec(String(branch || ''));
  return m ? m[1] : null;
}

const STATUS_FIELDS = ['summary', 'status', 'issuetype', 'assignee', 'project'];

/**
 * Status of many issues with one JQL search per 100 keys: {KEY: issue}. Keys Jira doesn't
 * know (or you can't see) are left out; Jira refuses the whole query for them, so the search
 * runs again without the keys its error names.
 */
async function issueStatuses(creds, keys, fetchImpl) {
  const want = [...new Set((keys || []).filter(k => KEY_RE.test(String(k))))];
  const out = {};
  for (let i = 0; i < want.length; i += 100) {
    let batch = want.slice(i, i + 100);
    for (let tries = 0; batch.length && tries < 5; tries++) {
      try {
        const res = await call(creds, '/rest/api/3/search/jql', {
          method: 'POST', fetchImpl, body: { jql: `key in (${batch.join(',')})`, maxResults: 100, fields: STATUS_FIELDS },
        });
        for (const it of res.issues || []) out[it.key] = mapIssue(creds, it);
        break;
      } catch (e) {
        if (!/\b400\b/.test(e.message)) throw e;
        const bad = new Set((e.message.match(/[A-Z][A-Z0-9_]*-\d+/g) || []).filter(k => batch.includes(k)));
        if (!bad.size) throw e;
        batch = batch.filter(k => !bad.has(k));
      }
    }
  }
  return out;
}

/** What an issue can move to now: [{id, name, to, toCat}] (Jira's workflow order). */
async function transitions(creds, key, fetchImpl) {
  if (!KEY_RE.test(String(key))) throw new Error(`"${key}" is not an issue key.`);
  const r = await call(creds, `/rest/api/3/issue/${key}/transitions`, { fetchImpl });
  return (r.transitions || []).filter(t => t.isAvailable !== false).map(t => ({
    id: String(t.id), name: t.name || '',
    to: t.to ? t.to.name || '' : '', toCat: t.to && t.to.statusCategory ? t.to.statusCategory.key : 'new',
  }));
}

/** Apply a transition (by id) to an issue. */
async function transition(creds, key, id, fetchImpl) {
  if (!KEY_RE.test(String(key))) throw new Error(`"${key}" is not an issue key.`);
  if (!/^\d+$/.test(String(id))) throw new Error('Choose a transition.');
  await call(creds, `/rest/api/3/issue/${key}/transitions`, { method: 'POST', fetchImpl, body: { transition: { id: String(id) } } });
}

/** The transition called `name`, or else the one that leads to a status called `name` (any case). */
function pickTransition(list, name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  return list.find(t => t.name.toLowerCase() === n) || list.find(t => t.to.toLowerCase() === n) || null;
}

/**
 * "After Push, move the issue to": moves `key` with the transition (or to the status) named
 * `name`. Resolves {moved, from, to} or {moved: false, reason} when there is nothing to do.
 */
async function moveIssueTo(creds, key, name, fetchImpl) {
  const now = (await issueStatuses(creds, [key], fetchImpl))[key];
  if (!now) return { moved: false, reason: `${key} is not in Jira (or you can't see it)` };
  if (now.status.toLowerCase() === String(name).trim().toLowerCase()) return { moved: false, reason: `${key} is already ${now.status}` };
  const t = pickTransition(await transitions(creds, key, fetchImpl), name);
  if (!t) return { moved: false, reason: `${key} (${now.status}) can't move to "${name}" from there` };
  await transition(creds, key, t.id, fetchImpl);
  return { moved: true, from: now.status, to: t.to || t.name };
}

module.exports = {
  normalizeSite, call, whoami, myIssues, boards, boardBacklog, issueDetail, mapIssue, branchName, words,
  keyFromBranch, issueStatuses, transitions, transition, pickTransition, moveIssueTo,
  MY_ISSUES_JQL, DEFAULT_TEMPLATE, DEFAULT_MAX,
};
