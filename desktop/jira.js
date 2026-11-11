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
  return r.json();
}

/** The account the credentials belong to. */
async function whoami(creds, fetchImpl) {
  const u = await call(creds, '/rest/api/3/myself', { fetchImpl });
  return { accountId: u.accountId, name: u.displayName || u.emailAddress || creds.email };
}

const MY_ISSUES_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';

/** Open issues assigned to you, most recently updated first (up to 100). */
async function myIssues(creds, fetchImpl) {
  const res = await call(creds, '/rest/api/3/search/jql', {
    method: 'POST', fetchImpl,
    body: { jql: MY_ISSUES_JQL, maxResults: 100, fields: ['summary', 'status', 'priority', 'issuetype', 'updated', 'project', 'parent'] },
  });
  return (res.issues || []).map(i => {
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
      updated: f.updated ? Date.parse(f.updated) : 0,
      url: `${creds.site}/browse/${i.key}`,
    };
  });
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

module.exports = { normalizeSite, call, whoami, myIssues, branchName, words, MY_ISSUES_JQL, DEFAULT_TEMPLATE, DEFAULT_MAX };
