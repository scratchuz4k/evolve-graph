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
