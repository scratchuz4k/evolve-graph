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

async function call(token, pathname, fetchImpl = fetch) {
  const r = await fetchImpl(API + pathname, {
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'git-graph',
    },
  });
  if (r.status === 401) throw new Error('GitHub rejected the login (expired or revoked). Connect again.');
  if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') throw new Error('GitHub rate limit reached. Try again in a few minutes.');
  if (!r.ok) throw new Error(`GitHub answered ${r.status} ${r.statusText}.`);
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

/** How long a result is reused: finished for the session, running 30 s, nothing (yet) 2 min. */
function ciTtl(r) {
  if (r.state === 'pending') return 30000;
  if (!r.state) return 120000; // not pushed yet, or no checks queued yet
  return Infinity;
}

/**
 * Per-commit CI cache: `get(token, repo, shas)` resolves {sha: result}, asking GitHub only for
 * commits not cached or expired, a few at a time. `fetchImpl` and `now` are injectable for tests.
 */
function ciCache({ fetchImpl, now = Date.now, parallel = 6 } = {}) {
  const map = new Map(); // owner/name@sha -> {at, ttl, r}
  return {
    async get(token, repo, shas) {
      const key = sha => `${repo.owner}/${repo.name}@${sha}`.toLowerCase(), out = {}, todo = [];
      const keep = (sha, r) => { map.set(key(sha), { at: now(), ttl: ciTtl(r), r }); out[sha] = r; };
      for (const sha of shas) {
        const c = map.get(key(sha));
        if (c && now() - c.at < c.ttl) out[sha] = c.r; else todo.push(sha);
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
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'git-graph' },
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

module.exports = { whoami, listRepos, deviceStart, devicePoll, gitCredentialToken, DEVICE_ERRORS };

// CI status
Object.assign(module.exports, { ciRemoteRepo, mergeCi, commitCi, ciTtl, ciCache });
