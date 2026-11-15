'use strict';
/*
 * Sentry for the integrations (sentry.io, or a self-hosted Sentry). Runs in the main process
 * only; pages never see the token.
 *
 * Connects with a personal token (User Auth Token: Settings → Account → API → Personal Tokens)
 * with the scopes org:read, project:read and event:read, plus event:write to resolve and ignore
 * issues. It sees what you see in Sentry.
 *
 * sentry.io keeps each organization's data in a region (us.sentry.io, de.sentry.io): the
 * organization list says which, and every call about that organization goes there.
 */

const DEFAULT_HOST = 'https://sentry.io';
const SCOPES = 'org:read, project:read, event:read and event:write';

/** "sentry.io", "sentry.acme.com" or a pasted URL → "https://sentry.io". http only for this computer. */
function normalizeHost(input) {
  let s = String(input || '').trim() || DEFAULT_HOST;
  if (!/^[a-z]+:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new Error(`"${input}" is not a Sentry address.`); }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The Sentry address must use https.');
  if (/(^|\.)sentry\.io$/i.test(u.hostname)) return DEFAULT_HOST; // us.sentry.io, de.sentry.io: regions of sentry.io
  return u.protocol + '//' + u.host.toLowerCase();
}

/**
 * Where an organization's API lives. The token only ever goes to the host you entered or, for
 * sentry.io, one of its region hosts (*.sentry.io over https).
 */
function regionFor(host, regionUrl) {
  if (!regionUrl || host !== DEFAULT_HOST) return host; // self-hosted: everything on its one host
  let u;
  try { u = new URL(regionUrl); } catch { return host; }
  return u.protocol === 'https:' && /(^|\.)sentry\.io$/i.test(u.hostname) && !u.port ? 'https://' + u.hostname.toLowerCase() : host;
}

/** The cursor of the next page from a Link header, when Sentry says there are more results. */
function nextCursor(link) {
  for (const part of String(link || '').split(',')) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) {
      const m = /cursor="([^"]+)"/.exec(part);
      if (m) return m[1];
    }
  }
  return null;
}

async function call(base, token, pathname, { method = 'GET', body, fetchImpl = fetch } = {}) {
  let r;
  try {
    r = await fetchImpl(base + pathname, {
      method,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`Can't reach ${base} (${e.cause && e.cause.code || e.message}).`);
  }
  if (r.status === 401) throw new Error("Sentry didn't accept that token (wrong, expired or revoked).");
  if (r.status === 403) throw new Error(`Sentry refused access (403). The token needs the scopes ${SCOPES}.`);
  if (r.status === 404) { const e = new Error('Not found on Sentry (404).'); e.status = 404; throw e; }
  if (r.status === 429) throw new Error('Sentry rate limit reached. Try again in a minute.');
  if (!r.ok) {
    let msg = '';
    try { const j = await r.json(); msg = typeof j.detail === 'string' ? j.detail : ''; } catch { /* not JSON */ }
    throw new Error(`Sentry answered ${r.status} ${r.statusText}${msg ? ': ' + msg : ''}.`);
  }
  const link = r.headers && typeof r.headers.get === 'function' ? r.headers.get('link') : null;
  return { data: r.status === 204 ? null : await r.json(), next: nextCursor(link) };
}
const get = async (base, token, pathname, fetchImpl) => (await call(base, token, pathname, { fetchImpl })).data;

/** Every page of a list (cursor pagination), up to `max` items. */
async function paged(base, token, pathname, fetchImpl, max = 500) {
  const out = [];
  for (let cursor = null, pages = 0; out.length < max && pages < 20; pages++) {
    const sep = pathname.includes('?') ? '&' : '?';
    const { data, next } = await call(base, token, pathname + (cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''), { fetchImpl });
    out.push(...(Array.isArray(data) ? data : []));
    if (!next) break;
    cursor = next;
  }
  return out.slice(0, max);
}

/** The person the token belongs to, and the organizations they're in (with each one's API host). */
async function whoami(host, token, fetchImpl) {
  const root = await get(host, token, '/api/0/', fetchImpl);
  if (!root || !root.user) {
    throw new Error("That token isn't a personal one (an organization or integration token can't read issues). "
      + 'Create a User Auth Token under Settings → Account → API → Personal Tokens.');
  }
  const orgs = await get(host, token, '/api/0/organizations/?member=1', fetchImpl);
  const list = (Array.isArray(orgs) ? orgs : []).map(o => ({
    slug: String(o.slug), name: o.name || o.slug,
    region: regionFor(host, o.links && o.links.regionUrl),
  }));
  if (!list.length) throw new Error("This Sentry account isn't a member of any organization.");
  const u = root.user;
  return { name: u.name || u.username || u.email || '', email: u.email || '', orgs: list };
}

const SLUG_RE = /^[\w.-]{1,100}$/;
const ID_RE = /^\d{1,20}$/;
const orgPath = creds => {
  if (!SLUG_RE.test(String(creds.org))) throw new Error('No Sentry organization chosen.');
  return `/api/0/organizations/${encodeURIComponent(creds.org)}`;
};

/** The organization's projects you can see: [{id, slug, name, platform}]. */
async function projects(creds, fetchImpl) {
  const list = await paged(creds.region, creds.token, `${orgPath(creds)}/projects/`, fetchImpl);
  return list.map(p => ({ id: String(p.id), slug: String(p.slug), name: p.name || p.slug, platform: p.platform || '' }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

const time = s => (s ? Date.parse(s) || 0 : 0);
/** A Sentry issue as the pages use it. */
function mapIssue(i) {
  const p = i.project || {}, md = i.metadata || {};
  const trend = i.stats && Array.isArray(i.stats['24h']) ? i.stats['24h'].map(x => +x[1] || 0) : [];
  return {
    id: String(i.id),
    shortId: i.shortId || String(i.id),
    title: i.title || md.title || '(no title)',
    culprit: i.culprit || '',
    type: md.type || '', value: md.value || '',
    level: i.level || 'error',
    status: i.status || 'unresolved', // unresolved | resolved | ignored
    substatus: i.substatus || '',     // new | regressed | escalating | ongoing | archived_…
    unhandled: !!i.isUnhandled,
    count: +i.count || 0,
    users: +i.userCount || 0,
    firstSeen: time(i.firstSeen),
    lastSeen: time(i.lastSeen),
    url: /^https?:\/\//i.test(i.permalink || '') ? i.permalink : '',
    project: { id: String(p.id || ''), slug: p.slug || '', name: p.name || p.slug || '' },
    trend,
  };
}

/**
 * Unresolved issues, most recently seen first (up to 100). `projectIds` limits them to those
 * projects; without it, every project you can see.
 */
async function issues(creds, { projectIds, query = 'is:unresolved', limit = 100 } = {}, fetchImpl) {
  const q = new URLSearchParams({ query, statsPeriod: '24h', sort: 'date', limit: String(Math.min(100, limit)) });
  const ids = (projectIds || []).filter(x => ID_RE.test(String(x)));
  if (ids.length) for (const id of ids) q.append('project', String(id));
  else q.append('project', '-1');
  const list = await get(creds.region, creds.token, `${orgPath(creds)}/issues/?${q}`, fetchImpl);
  return (Array.isArray(list) ? list : []).map(mapIssue);
}

function mapFrame(f) {
  return {
    file: String(f.filename || f.absPath || f.module || ''),
    abs: String(f.absPath || ''),
    fn: String(f.function || ''),
    line: Number.isInteger(f.lineNo) ? f.lineNo : null,
    inApp: !!f.inApp,
    context: (Array.isArray(f.context) ? f.context : []).filter(c => Array.isArray(c)).map(([n, code]) => [+n || 0, String(code ?? '')]),
  };
}
/** The parts of an event the drawer shows. Frames newest first (where it broke, then its callers). */
function mapEvent(e) {
  const entries = Array.isArray(e.entries) ? e.entries : [];
  const entry = type => entries.find(x => x && x.type === type);
  const exc = entry('exception'), msg = entry('message'), crumbs = entry('breadcrumbs'), req = entry('request');
  // Sentry lists chained exceptions cause first; the one that was thrown last is the issue's
  const exceptions = ((exc && exc.data && exc.data.values) || []).map(v => ({
    type: String(v.type || ''), value: String(v.value || ''),
    handled: v.mechanism && typeof v.mechanism.handled === 'boolean' ? v.mechanism.handled : null,
    frames: ((v.stacktrace && v.stacktrace.frames) || []).map(mapFrame).reverse(),
  })).reverse();
  const tags = (Array.isArray(e.tags) ? e.tags : []).map(t => ({ key: String(t.key), value: String(t.value) }));
  const tag = k => (tags.find(t => t.key === k) || {}).value || '';
  return {
    id: String(e.eventID || e.id || ''),
    date: time(e.dateCreated),
    message: msg && msg.data ? String(msg.data.formatted || msg.data.message || '') : String(e.message || ''),
    exceptions,
    breadcrumbs: ((crumbs && crumbs.data && crumbs.data.values) || []).slice(-30).map(b => ({
      at: time(b.timestamp), category: String(b.category || b.type || ''), level: String(b.level || ''),
      message: String(b.message || (b.data && (b.data.url || b.data.to)) || ''),
    })),
    request: req && req.data && req.data.url ? { method: String(req.data.method || ''), url: String(req.data.url) } : null,
    tags,
    release: (e.release && e.release.version) || tag('release'),
    environment: tag('environment'),
    user: e.user ? { id: String(e.user.id || ''), email: String(e.user.email || ''), name: String(e.user.username || e.user.name || '') } : null,
  };
}

/** An organization path, falling back to the older /api/0/issues/… one when the server is older. */
async function orgOrLegacy(creds, rest, fetchImpl) {
  try { return await get(creds.region, creds.token, `${orgPath(creds)}/issues/${rest}`, fetchImpl); } catch (e) {
    if (e.status !== 404) throw e;
    return get(creds.region, creds.token, `/api/0/issues/${rest}`, fetchImpl);
  }
}

/** Everything the issue drawer shows: the issue, its releases and its latest event. */
async function issueDetail(creds, id, fetchImpl) {
  if (!ID_RE.test(String(id))) throw new Error(`"${id}" is not a Sentry issue id.`);
  const [i, e] = await Promise.all([
    orgOrLegacy(creds, `${id}/`, fetchImpl),
    orgOrLegacy(creds, `${id}/events/latest/`, fetchImpl).catch(err => { if (err.status === 404) return null; throw err; }),
  ]);
  return {
    ...mapIssue(i),
    firstRelease: (i.firstRelease && i.firstRelease.version) || '',
    lastRelease: (i.lastRelease && i.lastRelease.version) || '',
    event: e ? mapEvent(e) : null,
  };
}

const ACTIONS = {
  resolve: { status: 'resolved' },
  resolveNext: { status: 'resolved', statusDetails: { inNextRelease: true } },
  ignore: { status: 'ignored', statusDetails: {} },
  unresolve: { status: 'unresolved' },
};
/** Resolve, resolve in the next release, ignore, or reopen an issue. Returns its new status. */
async function setStatus(creds, id, action, fetchImpl) {
  if (!ID_RE.test(String(id))) throw new Error(`"${id}" is not a Sentry issue id.`);
  const body = ACTIONS[action];
  if (!body) throw new Error(`Unknown action "${action}".`);
  const { data } = await call(creds.region, creds.token, `${orgPath(creds)}/issues/${id}/`, { method: 'PUT', body, fetchImpl });
  return { status: (data && data.status) || body.status };
}

/**
 * A frame's path without what JavaScript bundlers put around it: webpack:///./resources/js/app.js,
 * webpack://cpq-web/./src/x.js, app:///build/assets/app.js, https://host/js/app.js?v=3, ~/src/x.js.
 */
function framePath(p) {
  let s = String(p || '').replace(/\\/g, '/').replace(/[?#].*$/, '');
  const m = /^([a-z][\w+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(s);
  if (m) s = /^https?$/i.test(m[1]) ? m[3] || '' : (m[2] ? m[2] + '/' : '') + (m[3] || '');
  return s.replace(/^~\//, '');
}

/**
 * Where a stack frame's file may be in the repository, best guess first. Laravel's SDK usually
 * reports paths from the project root ("/app/Http/Kernel.php"); a full server path
 * ("/var/www/html/app/Http/Kernel.php") is tried with leading folders dropped one by one.
 */
function pathCandidates(file, abs) {
  const out = [];
  for (const p of [file, abs]) {
    const parts = framePath(p).split('/').filter(x => x && x !== '.');
    if (/^[a-z]:$/i.test(parts[0] || '')) parts.shift(); // C:/…
    if (!parts.length || parts.some(x => x === '..')) continue;
    for (let k = 0; k < parts.length && k < 8; k++) {
      const rel = parts.slice(k).join('/');
      if (!out.includes(rel)) out.push(rel);
    }
  }
  return out.slice(0, 12);
}

/**
 * The repository a project's code is probably in, or null. repos = [{path, names: [folder, remote]}].
 * Same name first (cpq-api → cpq-api); else the repository whose name starts the project's
 * (cpq-api and cpq-web → cpq), the longest such name winning.
 */
function guessRepo(project, repos) {
  const norm = s => String(s || '').toLowerCase().replace(/\.git$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const want = [...new Set([project.slug, project.name].map(norm).filter(Boolean))];
  const named = (repos || []).map(r => ({ r, names: [...new Set((r.names || []).map(norm).filter(Boolean))] }));
  const same = named.find(x => x.names.some(n => want.includes(n)));
  if (same) return same.r;
  let best = null, len = 0;
  for (const x of named) {
    for (const n of x.names) if (n.length > len && want.some(w => w.startsWith(n + '-'))) { best = x.r; len = n.length; }
  }
  return best;
}

module.exports = {
  DEFAULT_HOST, normalizeHost, regionFor, nextCursor, call, whoami, projects, issues, issueDetail, setStatus,
  mapIssue, mapEvent, framePath, pathCandidates, guessRepo,
};
