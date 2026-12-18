'use strict';
/*
 * GitHub for the integrations. Runs in the main process only; pages never see a token.
 *
 * Three ways to get a token:
 *   - device flow ("Sign in with GitHub"): your own OAuth App's client ID, a code you enter on
 *     github.com/login/device, polled until you authorize;
 *   - git's login: ask Git Credential Manager (`git credential fill`) for the GitHub token your
 *     pushes already use, without prompting;
 *   - a personal access token pasted in.
 */
const { spawn } = require('node:child_process');

const API = 'https://api.github.com';
const SCOPES = 'repo'; // list and clone private repositories

async function call(token, pathname, fetchImpl = fetch, { method = 'GET', body } = {}) {
  let r;
  try {
    r = await fetchImpl(API + pathname, {
      method,
      headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'evolve-graph',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`Can't reach GitHub (${e.cause && e.cause.code || e.message}).`);
  }
  if (r.status === 401) throw new Error('GitHub rejected the login (expired or revoked). Connect again.');
  if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') throw new Error('GitHub rate limit reached. Try again in a few minutes.');
  if (!r.ok) {
    // validation errors (422) say what is wrong: "A pull request already exists for acme:feat."
    let msg = '';
    try {
      const j = await r.json();
      msg = (j.errors || []).map(x => (typeof x === 'string' ? x : x.message)).filter(Boolean).join(' ') || j.message || '';
    } catch { /* not JSON */ }
    const err = new Error(`GitHub answered ${r.status} ${r.statusText}${msg ? ': ' + msg : ''}.`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

/** The account a token belongs to. */
async function whoami(token, fetchImpl) {
  const u = await call(token, '/user', fetchImpl);
  return { login: u.login, name: u.name || u.login };
}

/** Repositories the token can see (own, collaborator, organizations), most recently pushed first. */
async function listRepos(token, fetchImpl) {
  const out = [];
  for (let page = 1; page <= 10; page++) { // up to 1000 repositories
    const batch = await call(token, `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`, fetchImpl);
    out.push(...batch.map(r => ({
      fullName: r.full_name, name: r.name, owner: r.owner && r.owner.login, private: r.private,
      fork: r.fork, archived: r.archived, description: r.description || '', pushedAt: r.pushed_at,
      cloneUrl: r.clone_url, sshUrl: r.ssh_url,
    })));
    if (batch.length < 100) break;
  }
  return out;
}

// ------------------------------------------------------------------ CI status (checks + statuses)

/** {owner, name} of a GitHub remote URL (https, ssh://, scp-style git@github.com:o/r), or null. */
function ciRemoteRepo(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
  return m ? { owner: m[1], name: m[2] } : null;
}

// Each check gets one state: failure, pending, success or neutral (skipped, neutral, stale).
const CI_FAIL = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);
const CI_ORDER = { failure: 0, pending: 1, success: 2, neutral: 3 };
const when = t => (t ? Date.parse(t) || null : null);

/** A check run (GitHub Actions and other apps) as one list item. */
function ciFromRun(r) {
  const done = r.status === 'completed', c = r.conclusion || '';
  const state = !done ? 'pending' : c === 'success' ? 'success' : CI_FAIL.has(c) ? 'failure' : 'neutral';
  const started = when(r.started_at), finished = done ? when(r.completed_at) : null;
  return {
    kind: 'check', name: r.name || 'check', state,
    label: (done ? c || 'completed' : r.status || 'queued').replace(/_/g, ' '),
    app: (r.app && r.app.name) || '', url: r.html_url || r.details_url || '', started, finished,
    duration: started && finished ? Math.max(0, finished - started) : null,
  };
}
/** A legacy commit status (CircleCI, Jenkins, Vercel...) as one list item. */
function ciFromStatus(s) {
  const state = s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure'; // failure, error
  return {
    kind: 'status', name: s.context || 'status', state, label: s.state || '', app: s.description || '',
    url: s.target_url || '', started: when(s.created_at), finished: state === 'pending' ? null : when(s.updated_at), duration: null,
  };
}
/**
 * Check runs + legacy statuses -> {state, counts, checks}, failing checks first.
 * state: failure if any failed, else pending if any still runs, else success, else neutral;
 * null when the commit has no checks at all.
 */
function mergeCi(runs = [], statuses = []) {
  const checks = [...runs.map(ciFromRun), ...statuses.map(ciFromStatus)]
    .sort((a, b) => CI_ORDER[a.state] - CI_ORDER[b.state] || a.name.localeCompare(b.name));
  const counts = { failure: 0, pending: 0, success: 0, neutral: 0 };
  for (const c of checks) counts[c.state]++;
  const state = !checks.length ? null : counts.failure ? 'failure' : counts.pending ? 'pending' : counts.success ? 'success' : 'neutral';
  return { state, counts, checks };
}

/** GitHub's "no such commit there" (422) or "no such repository / no access" (404). */
const ciMissing = e => { const m = /GitHub answered (404|422)\b/.exec(e.message); return m ? (m[1] === '404' ? 'repo' : 'commit') : null; };

/** One commit's check runs and statuses, merged. Unknown commit / repository: {state: null, missing}. */
async function commitCi(token, repo, sha, fetchImpl) {
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/commits/${sha}`;
  try {
    const runs = [];
    for (let page = 1; page <= 3; page++) { // up to 300 check runs
      const j = await call(token, `${base}/check-runs?per_page=100&page=${page}`, fetchImpl);
      const batch = j.check_runs || [];
      runs.push(...batch);
      if (batch.length < 100 || runs.length >= (j.total_count || 0)) break;
    }
    const st = await call(token, `${base}/status?per_page=100`, fetchImpl);
    return mergeCi(runs, st.statuses || []); // st.state is "pending" even with no statuses: not used
  } catch (e) {
    const m = ciMissing(e);
    if (m) return { state: null, counts: null, checks: [], missing: m };
    throw e;
  }
}

/**
 * How long a result is reused: finished for the session, running 30 s, nothing (yet) 2 min.
 * A "hot" commit (a branch tip just pushed) with nothing yet: 15 s, since its checks are about
 * to appear (GitHub didn't know the commit, or hadn't queued its workflows, when last asked).
 */
const CI_HOT_TTL = 15000;
function ciTtl(r, hot = false) {
  if (r.state === 'pending') return 30000;
  if (!r.state) return hot ? CI_HOT_TTL : 120000; // not pushed yet, or no checks queued yet
  return Infinity;
}

/**
 * Per-commit CI cache: `get(token, repo, shas, hot)` resolves {sha: result}, asking GitHub only for
 * commits not cached or expired, a few at a time. `hot`: commits whose "nothing yet" expires
 * sooner (see ciTtl). `fetchImpl` and `now` are injectable for tests.
 */
function ciCache({ fetchImpl, now = Date.now, parallel = 6 } = {}) {
  const map = new Map(); // owner/name@sha -> {at, ttl, r}
  return {
    async get(token, repo, shas, hot = []) {
      const key = sha => `${repo.owner}/${repo.name}@${sha}`.toLowerCase(), out = {}, todo = [];
      const isHot = new Set(hot);
      const keep = (sha, r) => { map.set(key(sha), { at: now(), r }); out[sha] = r; };
      for (const sha of shas) {
        const c = map.get(key(sha));
        if (c && now() - c.at < ciTtl(c.r, isHot.has(sha))) out[sha] = c.r; else todo.push(sha);
      }
      let err = null;
      const work = async () => {
        while (todo.length && !err) {
          const sha = todo.shift();
          try {
            const r = await commitCi(token, repo, sha, fetchImpl);
            keep(sha, r);
            if (r.missing === 'repo') for (const s of todo.splice(0)) keep(s, r); // the rest would answer the same
          } catch (e) { err = e; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, work));
      if (err && !Object.keys(out).length) throw err;
      return out;
    },
    clear() { map.clear(); },
  };
}

// ------------------------------------------------------------------ device flow

async function form(url, params, fetchImpl) {
  const r = await fetchImpl(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'evolve-graph' },
    body: new URLSearchParams(params).toString(),
  });
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON error page */ }
  if (!r.ok && !j.error) throw new Error(`GitHub answered ${r.status} ${r.statusText}.`);
  return j;
}

const DEVICE_ERRORS = {
  access_denied: 'You cancelled the authorization on GitHub.',
  expired_token: 'The code expired before it was entered. Start the sign-in again.',
  device_flow_disabled: 'Device flow is turned off for this OAuth App. On GitHub open the app (Settings → Developer settings → OAuth Apps), tick "Enable Device Flow" and save.',
  incorrect_client_credentials: "GitHub doesn't know that Client ID. Check it in the app's settings on GitHub.",
  unsupported_grant_type: 'GitHub rejected the request (unsupported grant type).',
};

/** Step 1: get a user code to enter on github.com/login/device. */
async function deviceStart(clientId, fetchImpl = fetch) {
  const j = await form('https://github.com/login/device/code', { client_id: clientId, scope: SCOPES }, fetchImpl);
  if (j.error) throw new Error(DEVICE_ERRORS[j.error] || j.error_description || j.error);
  return { deviceCode: j.device_code, userCode: j.user_code, verificationUri: j.verification_uri, expiresIn: j.expires_in, interval: j.interval || 5 };
}

/**
 * Step 2: poll until the user authorizes (or cancels / the code expires). Resolves the access
 * token. `signal.cancelled = true` stops it. `sleep` is injectable for tests.
 */
async function devicePoll(clientId, start, { fetchImpl = fetch, signal = {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let interval = start.interval;
  const until = Date.now() + start.expiresIn * 1000;
  while (Date.now() < until) {
    await sleep(interval * 1000);
    if (signal.cancelled) throw new Error('Sign-in cancelled.');
    const j = await form('https://github.com/login/oauth/access_token', {
      client_id: clientId, device_code: start.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }, fetchImpl);
    if (j.access_token) return j.access_token;
    if (j.error === 'authorization_pending') continue;
    if (j.error === 'slow_down') { interval = (j.interval || interval + 5); continue; }
    throw new Error(DEVICE_ERRORS[j.error] || j.error_description || j.error || 'Sign-in failed.');
  }
  throw new Error(DEVICE_ERRORS.expired_token);
}

// ------------------------------------------------------------------ git's login

/**
 * The GitHub token git already uses, from its credential helper (Git Credential Manager on
 * Windows), without any prompt or window. `run` is injectable for tests.
 */
function gitCredentialToken(run = spawn) {
  return new Promise((resolve, reject) => {
    let c;
    try {
      c = run('git', ['credential', 'fill'], {
        windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      });
    } catch (e) { return reject(new Error('Could not run git: ' + e.message)); }
    let out = '';
    const timer = setTimeout(() => { c.kill(); reject(new Error('git took too long to answer.')); }, 20000);
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', () => {});
    c.on('error', e => { clearTimeout(timer); reject(new Error('Could not run git: ' + e.message)); });
    c.on('close', code => {
      clearTimeout(timer);
      const m = /^password=(.+)$/m.exec(out);
      if (code === 0 && m) return resolve(m[1].trim());
      reject(new Error('git has no GitHub login stored yet. Fetch or push a GitHub repository over https once '
        + '(Git Credential Manager asks you to sign in), then try again.'));
    });
    c.stdin.end('protocol=https\nhost=github.com\n\n');
  });
}

// ------------------------------------------------------------------ pull requests

/** {owner, name, slug: "owner/name"} of a GitHub remote URL (https, ssh, scp-style), else null. */
function parseRemote(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/:]+@)?github\.com(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
  return m ? { owner: m[1], name: m[2], slug: `${m[1]}/${m[2]}` } : null;
}
/** {remote name: "owner/name"} for the remotes that point at GitHub ([{name, url}] from git). */
function githubRemotes(list) {
  const out = {};
  for (const r of list || []) { const p = parseRemote(r.url); if (p) out[r.name] = p.slug; }
  return out;
}
const SLUG_RE = /^(?!\.+\/)[\w.-]+\/(?!\.+$)[\w.-]+$/; // owner/name, never "../x" or "x/.."
const checkSlug = slug => { if (!SLUG_RE.test(String(slug))) throw new Error(`"${slug}" is not a GitHub repository.`); return slug; };

/** A pull request as the pages use it. state: open | draft | merged | closed. */
function mapPull(p) {
  const state = p.merged_at ? 'merged' : p.state === 'open' ? (p.draft ? 'draft' : 'open') : 'closed';
  return {
    number: p.number, title: p.title || '', state, url: p.html_url,
    author: p.user ? p.user.login : '',
    head: { slug: p.head && p.head.repo ? p.head.repo.full_name : null, ref: p.head ? p.head.ref : '', sha: p.head ? p.head.sha : '' },
    base: { slug: p.base && p.base.repo ? p.base.repo.full_name : null, ref: p.base ? p.base.ref : '' },
    updated: p.updated_at ? Date.parse(p.updated_at) : 0,
    labels: (p.labels || []).map(l => ({ name: l.name || '', color: /^[0-9a-f]{6}$/i.test(l.color || '') ? l.color : '' })).filter(l => l.name),
    reviewers: [...(p.requested_reviewers || []).map(u => u && u.login), ...(p.requested_teams || []).map(t => t && t.slug && '@' + t.slug)].filter(Boolean),
  };
}

/**
 * A repository's pull requests: every open one (up to 100) plus the 100 most recently updated
 * of any state, so merged and closed branches find theirs too.
 */
async function repoPulls(token, slug, fetchImpl) {
  checkSlug(slug);
  const [open, recent] = await Promise.all([
    call(token, `/repos/${slug}/pulls?state=open&per_page=100`, fetchImpl),
    call(token, `/repos/${slug}/pulls?state=all&sort=updated&direction=desc&per_page=100`, fetchImpl),
  ]);
  const seen = new Map();
  for (const p of [...open, ...recent]) if (!seen.has(p.number)) seen.set(p.number, mapPull(p));
  return [...seen.values()];
}

const RANK = { open: 0, draft: 0, merged: 1, closed: 2 };
const headKey = (slug, ref) => `${String(slug).toLowerCase()}:${ref}`;
/** "owner/name:branch" → the branch's pull request: open (or draft) first, then the newest. */
function pullIndex(pulls) {
  const idx = new Map();
  for (const p of pulls) {
    if (!p.head.slug) continue; // its fork was deleted
    const k = headKey(p.head.slug, p.head.ref), cur = idx.get(k);
    if (!cur || RANK[p.state] < RANK[cur.state] || (RANK[p.state] === RANK[cur.state] && p.updated > cur.updated)) idx.set(k, p);
  }
  return idx;
}

/**
 * Where a ref lives on GitHub, {slug, branch}, or null. `ref` is a sidebar ref
 * ({type: branch | remote, name, short, remote, upstream}); `remotes` is githubRemotes().
 * A local branch counts as its upstream; one without an upstream as `fallback`/<name>.
 */
function refHead(ref, remotes, fallback = 'origin') {
  if (!ref) return null;
  if (ref.type === 'remote') return remotes[ref.remote] ? { slug: remotes[ref.remote], branch: ref.short } : null;
  if (ref.type !== 'branch') return null;
  if (ref.upstream && !ref.gone) {
    const rem = Object.keys(remotes).sort((a, b) => b.length - a.length).find(r => ref.upstream.startsWith(r + '/'));
    return rem ? { slug: remotes[rem], branch: ref.upstream.slice(rem.length + 1) } : null;
  }
  return remotes[fallback] ? { slug: remotes[fallback], branch: ref.name } : null;
}

/**
 * {"branch:feat" | "remote:origin/feat": pull request} for the refs that have one. A merged or
 * closed pull request only counts while the branch is still where it was (`ref.target` = its
 * head commit): a long-lived branch like dev that moved on isn't "merged".
 */
function branchPulls(refs, remotes, pulls, fallback) {
  const idx = pullIndex(pulls), out = {};
  for (const r of refs || []) {
    const h = refHead(r, remotes, fallback), p = h && idx.get(headKey(h.slug, h.branch));
    if (p && (p.state === 'open' || p.state === 'draft' || !r.target || r.target === p.head.sha)) out[`${r.type}:${r.name}`] = p;
  }
  return out;
}

/** What Create pull request needs about a repository: its default branch and, for a fork, its parent. */
async function repoInfo(token, slug, fetchImpl) {
  const r = await call(token, `/repos/${checkSlug(slug)}`, fetchImpl);
  const brief = x => ({ slug: x.full_name, defaultBranch: x.default_branch });
  return { ...brief(r), fork: !!r.fork, parent: r.parent ? brief(r.parent) : null };
}

/** Branch names of a repository (up to 300). */
async function repoBranches(token, slug, fetchImpl) {
  checkSlug(slug);
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await call(token, `/repos/${slug}/branches?per_page=100&page=${page}`, fetchImpl);
    out.push(...batch.map(b => b.name));
    if (batch.length < 100) break;
  }
  return out;
}

/**
 * Open a pull request in `slug` (the base repository) from `head` = {slug, branch}: the head
 * repository is the same one, or a fork of it (then GitHub wants "owner:branch").
 */
async function createPull(token, { slug, head, base, title, body = '', draft = false }, fetchImpl) {
  checkSlug(slug);
  if (!head || !head.branch) throw new Error('Push the branch first.');
  if (!base) throw new Error('Choose the branch to merge into.');
  if (!String(title || '').trim()) throw new Error('Enter a title.');
  const same = !head.slug || head.slug.toLowerCase() === slug.toLowerCase();
  const p = await call(token, `/repos/${slug}/pulls`, fetchImpl, {
    method: 'POST',
    body: { title: String(title).trim(), body: String(body || ''), head: same ? head.branch : `${head.slug.split('/')[0]}:${head.branch}`, base, draft: !!draft },
  });
  return mapPull(p);
}

// a branch name in a URL path: slashes stay (GitHub reads feature/x as one name); never "..", which
// would walk to another endpoint (git refuses it in branch names anyway)
function refPath(name) {
  const s = String(name || '');
  if (!s || s.includes('..') || s.startsWith('-') || /[\s~^:?*[\\]/.test(s)) throw new Error(`"${s}" is not a branch name.`);
  return encodeURIComponent(s).replace(/%2F/g, '/');
}
const ST = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'T', unchanged: 'M' };
const PATCH_MAX = 400000; // characters of one file's diff sent to the page

/**
 * What a pull request from `head` = {slug, branch} into `base` of `slug` would hold: its commits
 * (oldest first, as GitHub lists them; up to 250) and changed files with their diffs (up to 300).
 */
async function compare(token, { slug, base, head }, fetchImpl) {
  checkSlug(slug);
  if (!head || !head.branch) throw new Error('Push the branch first.');
  const same = !head.slug || head.slug.toLowerCase() === slug.toLowerCase();
  const spec = same ? refPath(head.branch) : `${checkSlug(head.slug).split('/')[0]}:${refPath(head.branch)}`;
  const r = await call(token, `/repos/${slug}/compare/${refPath(base)}...${spec}`, fetchImpl);
  const commits = (r.commits || []).map(c => {
    const a = (c.commit && c.commit.author) || {}, msg = (c.commit && c.commit.message) || '';
    return { h: c.sha, s: msg.split('\n')[0], body: msg, an: a.name || (c.author && c.author.login) || '', ae: a.email || '', t: a.date ? Date.parse(a.date) / 1000 : 0 };
  });
  const files = (r.files || []).map(f => {
    const patch = typeof f.patch === 'string' ? f.patch : '';
    return {
      path: f.filename, old: f.previous_filename || null, st: ST[f.status] || 'M',
      add: f.additions || 0, del: f.deletions || 0, bin: !patch && !(f.additions || f.deletions) && f.status !== 'renamed',
      patch: patch.length > PATCH_MAX ? patch.slice(0, patch.lastIndexOf('\n', PATCH_MAX)) : patch,
      cut: patch.length > PATCH_MAX, nopatch: !patch && !!(f.additions || f.deletions),
    };
  });
  return {
    status: r.status || '', ahead: r.ahead_by || 0, behind: r.behind_by || 0, total: r.total_commits ?? commits.length,
    commits, files, moreFiles: files.length >= 300,
  };
}

/**
 * The repository's pull request templates on `ref` (GitHub uses the base repository's default
 * branch): pull_request_template.md in .github/, the root or docs/, then the files of a
 * PULL_REQUEST_TEMPLATE/ folder there. [{name, path, body}], at most 10.
 */
const TPL_FILE = /^pull_request_template(\.(md|markdown|txt))?$/i;
const TPL_DIR = /^pull_request_template$/i;
const TPL_IN_DIR = /\.(md|markdown|txt)$/i;
async function prTemplates(token, slug, ref, fetchImpl) {
  checkSlug(slug);
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const enc = p => p.split('/').map(encodeURIComponent).join('/');
  const list = async dir => {
    try {
      const r = await call(token, `/repos/${slug}/contents/${enc(dir)}${q}`, fetchImpl);
      return Array.isArray(r) ? r : [];
    } catch (e) { if (e.status === 404) return []; throw e; }
  };
  const dirs = await Promise.all(['.github', '', 'docs'].map(list));
  const single = [], folders = [];
  for (const entries of dirs) {
    for (const x of entries) {
      if (x.type === 'file' && TPL_FILE.test(x.name)) single.push(x.path);
      else if (x.type === 'dir' && TPL_DIR.test(x.name)) folders.push(x.path);
    }
  }
  const many = (await Promise.all(folders.map(list))).flatMap(entries => entries
    .filter(x => x.type === 'file' && TPL_IN_DIR.test(x.name)).map(x => x.path)
    .sort((a, b) => a.localeCompare(b)));
  const paths = [...single, ...many].slice(0, 10);
  const read = async path => {
    try {
      const f = await call(token, `/repos/${slug}/contents/${enc(path)}${q}`, fetchImpl);
      if (!f || typeof f.content !== 'string') return null;
      const body = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8').replace(/\r\n?/g, '\n');
      const base = path.slice(path.lastIndexOf('/') + 1).replace(TPL_IN_DIR, '');
      return { name: single.includes(path) ? 'Default' : base.replace(/[-_]+/g, ' '), path, body };
    } catch (e) { if (e.status === 404) return null; throw e; }
  };
  return (await Promise.all(paths.map(read))).filter(Boolean);
}

/** Pull requests from a search (`is:pr is:open author:@me`), most recently updated first. */
async function searchPulls(token, query, fetchImpl) {
  const r = await call(token, `/search/issues?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=50`, fetchImpl);
  return (r.items || []).map(i => ({
    number: i.number, title: i.title || '', url: i.html_url,
    repo: String(i.repository_url || '').replace(/^.*\/repos\//, ''),
    state: i.draft ? 'draft' : i.state === 'open' ? 'open' : (i.pull_request && i.pull_request.merged_at ? 'merged' : 'closed'),
    author: i.user ? i.user.login : '', comments: i.comments || 0,
    updated: i.updated_at ? Date.parse(i.updated_at) : 0,
  }));
}
/** Home's GitHub view: your open pull requests, and the ones waiting for your review. */
async function myPulls(token, fetchImpl) {
  const [mine, review] = await Promise.all([
    searchPulls(token, 'is:pr is:open archived:false author:@me', fetchImpl),
    searchPulls(token, 'is:pr is:open archived:false review-requested:@me', fetchImpl),
  ]);
  return { mine, review };
}

// ------------------------------------------------------------------ text for a new pull request

/** Jira issue keys a branch name carries, most likely first ("feature/CPQ-571-Fix" → ["CPQ-571"]). */
function issueKeysIn(branch) {
  const s = String(branch || ''), out = [];
  const add = k => { if (!out.includes(k)) out.push(k); };
  for (const m of s.matchAll(/(?:^|[/_.-])([A-Z][A-Z0-9_]*-\d+)(?=$|[/_.-])/g)) add(m[1]);
  for (const m of s.matchAll(/(?:^|[/_.-])([a-z][a-z0-9_]*-\d+)(?=$|[/_.-])/gi)) add(m[1].toUpperCase());
  return out.slice(0, 3);
}
/**
 * Title and body: from the Jira issue when there is one, else from the branch name
 * ("CPQ-7-fix-the-price" → "CPQ-7: Fix the price").
 */
function pullText(branch, issue) {
  if (issue) return { title: `${issue.key}: ${issue.summary}`.trim(), body: `Jira: [${issue.key}](${issue.url})` };
  let last = String(branch || '').split('/').pop();
  const key = issueKeysIn(last)[0];
  if (key) last = last.replace(new RegExp(`(^|[_.-])${key}(?=$|[_.-])`, 'i'), '$1');
  last = last.replace(/[-_]+/g, ' ').trim();
  const words = last ? last[0].toUpperCase() + last.slice(1) : '';
  return { title: key ? `${key}: ${words}`.replace(/: $/, '') : words, body: '' };
}

module.exports = {
  whoami, listRepos, deviceStart, devicePoll, gitCredentialToken, DEVICE_ERRORS,
  parseRemote, githubRemotes, mapPull, repoPulls, pullIndex, refHead, branchPulls,
  repoInfo, repoBranches, createPull, searchPulls, myPulls, issueKeysIn, pullText,
  compare, prTemplates,
};

// CI status
Object.assign(module.exports, { ciRemoteRepo, mergeCi, commitCi, ciTtl, ciCache });
