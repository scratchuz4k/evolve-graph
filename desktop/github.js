'use strict';
// GitHub REST API calls for the integrations (runs in the main process only; pages never see the token).
const API = 'https://api.github.com';

async function call(token, pathname) {
  const r = await fetch(API + pathname, {
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'git-graph',
    },
  });
  if (r.status === 401) throw new Error('GitHub rejected the token (wrong, expired or revoked). Create a new one and connect again.');
  if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') throw new Error('GitHub rate limit reached. Try again in a few minutes.');
  if (!r.ok) throw new Error(`GitHub answered ${r.status} ${r.statusText}.`);
  return r.json();
}

/** The account the token belongs to. */
async function whoami(token) {
  const u = await call(token, '/user');
  return { login: u.login, name: u.name || u.login };
}

/** Repositories the token can see (own, collaborator, organizations), most recently pushed first. */
async function listRepos(token) {
  const out = [];
  for (let page = 1; page <= 10; page++) { // up to 1000 repositories
    const batch = await call(token, `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`);
    out.push(...batch.map(r => ({
      fullName: r.full_name, name: r.name, owner: r.owner && r.owner.login, private: r.private,
      fork: r.fork, archived: r.archived, description: r.description || '', pushedAt: r.pushed_at,
      cloneUrl: r.clone_url, sshUrl: r.ssh_url,
    })));
    if (batch.length < 100) break;
  }
  return out;
}

module.exports = { whoami, listRepos };
