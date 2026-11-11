// GitHub pull requests (branch badges, Create pull request, Home's lists) with GitHub faked. Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import gh from '../desktop/github.js';

const REPLY = Symbol('reply');
const reply = (status, body) => ({ [REPLY]: true, status, body });
/** fetch that answers by URL path (+ query) from `routes` and records every call. */
function fakeGithub(routes) {
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = new URL(url), key = `${opts.method || 'GET'} ${u.pathname}${u.search}`;
    calls.push({ key, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    const hit = Object.keys(routes).find(k => key === k || (k.endsWith('*') && key.startsWith(k.slice(0, -1))));
    const r = hit ? routes[hit] : reply(404, { message: 'Not Found' });
    const { status, body } = r && r[REPLY] ? r : { status: 200, body: r };
    return { ok: status < 300, status, statusText: status < 300 ? 'OK' : 'Error', headers: { get: () => null }, json: async () => body };
  };
  f.calls = calls;
  return f;
}
const pr = (number, ref, { state = 'open', draft = false, merged = false, repo = 'acme/app', updated = '2026-11-01T10:00:00Z', base = 'main' } = {}) => ({
  number, title: `PR ${number}`, state, draft, merged_at: merged ? updated : null, html_url: `https://github.com/acme/app/pull/${number}`,
  user: { login: 'marcos' }, updated_at: updated,
  head: { ref, sha: 'abc' + number, repo: repo ? { full_name: repo } : null }, base: { ref: base, repo: { full_name: 'acme/app' } },
});

test('parseRemote reads https, ssh and scp-style GitHub URLs, nothing else', () => {
  for (const url of ['https://github.com/acme/app.git', 'https://marcos@github.com/acme/app', 'git@github.com:acme/app.git', 'ssh://git@github.com/acme/app.git', 'https://github.com/acme/app/'])
    assert.equal(gh.parseRemote(url).slug, 'acme/app', url);
  assert.equal(gh.parseRemote('https://github.com/acme/my.repo.git').name, 'my.repo');
  for (const url of ['https://gitlab.com/acme/app.git', '/home/me/app', '', null, 'https://github.com/acme', 'https://notgithub.com/acme/app'])
    assert.equal(gh.parseRemote(url), null, String(url));
  assert.deepEqual(gh.githubRemotes([{ name: 'origin', url: 'git@github.com:me/app.git' }, { name: 'lab', url: 'https://gitlab.com/x/y' }]), { origin: 'me/app' });
});

test('repoPulls merges open and recent pull requests and maps their state', async () => {
  const f = fakeGithub({
    'GET /repos/acme/app/pulls?state=open&per_page=100': [pr(3, 'feat'), pr(4, 'wip', { draft: true })],
    'GET /repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=100': [pr(3, 'feat'), pr(2, 'old', { state: 'closed', merged: true }), pr(1, 'nope', { state: 'closed' })],
  });
  const list = await gh.repoPulls('tok', 'acme/app', f);
  assert.deepEqual(list.map(p => [p.number, p.state]), [[3, 'open'], [4, 'draft'], [2, 'merged'], [1, 'closed']]);
  assert.deepEqual(list[0].head, { slug: 'acme/app', ref: 'feat', sha: 'abc3' });
  assert.equal(list[0].url, 'https://github.com/acme/app/pull/3');
  assert.equal(f.calls[0].headers.Authorization, 'Bearer tok');
  await assert.rejects(gh.repoPulls('tok', '../evil', f), /not a GitHub repository/);
});

test('mapPull keeps labels (safe colours only) and requested reviewers and teams', () => {
  const p = gh.mapPull({ number: 7, state: 'open', html_url: 'u', title: 't',
    labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'x', color: 'red;background:url(x)' }, { name: '' }],
    requested_reviewers: [{ login: 'ana' }, null], requested_teams: [{ slug: 'core' }] });
  assert.deepEqual(p.labels, [{ name: 'bug', color: 'd73a4a' }, { name: 'x', color: '' }]);
  assert.deepEqual(p.reviewers, ['ana', '@core']);
  assert.deepEqual(gh.mapPull({ number: 1, state: 'open' }).labels, []);
});

test('branchPulls matches local branches by upstream and remote branches by remote', () => {
  const remotes = { origin: 'me/app', upstream: 'acme/app' };
  const pulls = [
    { number: 7, state: 'merged', head: { slug: 'me/app', ref: 'feat' }, updated: 1 },
    { number: 9, state: 'open', head: { slug: 'me/app', ref: 'feat' }, updated: 0 },       // open beats a newer merged one
    { number: 5, state: 'closed', head: { slug: 'acme/app', ref: 'fix' }, updated: 5 },
    { number: 6, state: 'closed', head: { slug: 'acme/app', ref: 'fix' }, updated: 9 },    // the newest of two closed
    { number: 8, state: 'open', head: { slug: 'Me/App', ref: 'renamed-on-gh' }, updated: 0 },
    { number: 4, state: 'open', head: { slug: null, ref: 'gone-fork' }, updated: 0 },
  ];
  const refs = [
    { type: 'branch', name: 'feat', short: 'feat', upstream: 'origin/feat' },
    { type: 'branch', name: 'local-name', short: 'local-name', upstream: 'origin/renamed-on-gh' },
    { type: 'branch', name: 'fix', short: 'fix', upstream: null },                 // no upstream: origin/fix (none)
    { type: 'branch', name: 'deleted', short: 'deleted', upstream: 'origin/feat', gone: true },
    { type: 'remote', name: 'upstream/fix', short: 'fix', remote: 'upstream' },
    { type: 'remote', name: 'origin/feat', short: 'feat', remote: 'origin' },
    { type: 'remote', name: 'lab/feat', short: 'feat', remote: 'lab' },             // not on GitHub
    { type: 'tag', name: 'v1', short: 'v1' },
  ];
  const got = gh.branchPulls(refs, remotes, pulls);
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([k, p]) => [k, p.number])),
    { 'branch:feat': 9, 'branch:local-name': 8, 'remote:upstream/fix': 6, 'remote:origin/feat': 9 });
});

test('branchPulls: a merged pull request only shows while the branch is still at its head', () => {
  const remotes = { origin: 'acme/app' };
  const pulls = [
    { number: 1, state: 'merged', head: { slug: 'acme/app', ref: 'feat', sha: 'aaa' }, updated: 1 },
    { number: 2, state: 'merged', head: { slug: 'acme/app', ref: 'dev', sha: 'old' }, updated: 1 },
    { number: 3, state: 'open', head: { slug: 'acme/app', ref: 'wip', sha: 'old' }, updated: 1 },
  ];
  const refs = [
    { type: 'remote', name: 'origin/feat', short: 'feat', remote: 'origin', target: 'aaa' },
    { type: 'remote', name: 'origin/dev', short: 'dev', remote: 'origin', target: 'newer' }, // moved on since
    { type: 'remote', name: 'origin/wip', short: 'wip', remote: 'origin', target: 'newer' }, // open: always
  ];
  assert.deepEqual(Object.keys(gh.branchPulls(refs, remotes, pulls)), ['remote:origin/feat', 'remote:origin/wip']);
});

test('refHead: where a branch lives on GitHub', () => {
  const remotes = { origin: 'me/app', 'my/fork': 'me/fork' };
  assert.deepEqual(gh.refHead({ type: 'branch', name: 'x', upstream: 'my/fork/feat/a' }, remotes), { slug: 'me/fork', branch: 'feat/a' });
  assert.deepEqual(gh.refHead({ type: 'branch', name: 'new-work', upstream: null }, remotes), { slug: 'me/app', branch: 'new-work' });
  assert.equal(gh.refHead({ type: 'branch', name: 'x', upstream: null }, remotes, 'nope'), null);
  assert.equal(gh.refHead({ type: 'tag', name: 'v1' }, remotes), null);
  assert.equal(gh.refHead(null, remotes), null);
});

test('repoInfo and repoBranches: default branch, a fork\'s parent, every page of branches', async () => {
  const names = n => Array.from({ length: n }, (_, i) => ({ name: 'b' + i }));
  const f = fakeGithub({
    'GET /repos/me/app': { full_name: 'me/app', default_branch: 'dev', fork: true, parent: { full_name: 'acme/app', default_branch: 'main' } },
    'GET /repos/me/app/branches?per_page=100&page=1': names(100),
    'GET /repos/me/app/branches?per_page=100&page=2': names(3),
  });
  assert.deepEqual(await gh.repoInfo('t', 'me/app', f), { slug: 'me/app', defaultBranch: 'dev', fork: true, parent: { slug: 'acme/app', defaultBranch: 'main' } });
  assert.equal((await gh.repoBranches('t', 'me/app', f)).length, 103);
});

test('createPull posts the pull request (same repository and from a fork)', async () => {
  const f = fakeGithub({ 'POST /repos/acme/app/pulls': reply(201, pr(12, 'CPQ-5-x', { draft: true })) });
  const p = await gh.createPull('t', { slug: 'acme/app', head: { slug: 'acme/app', branch: 'CPQ-5-x' }, base: 'main', title: ' CPQ-5: X ', body: 'b', draft: true }, f);
  assert.deepEqual([p.number, p.state], [12, 'draft']);
  assert.deepEqual(f.calls[0].body, { title: 'CPQ-5: X', body: 'b', head: 'CPQ-5-x', base: 'main', draft: true });
  assert.equal(f.calls[0].headers['Content-Type'], 'application/json');
  await gh.createPull('t', { slug: 'acme/app', head: { slug: 'me/app', branch: 'feat' }, base: 'main', title: 'T' }, f);
  assert.equal(f.calls[1].body.head, 'me:feat');
  await assert.rejects(gh.createPull('t', { slug: 'acme/app', head: { slug: 'acme/app', branch: 'x' }, base: 'main', title: '  ' }, f), /Enter a title/);
  await assert.rejects(gh.createPull('t', { slug: 'acme/app', head: { slug: 'acme/app', branch: 'x' }, base: '', title: 'T' }, f), /Choose the branch/);
});

test("createPull explains GitHub's validation errors", async () => {
  const f = fakeGithub({ 'POST /repos/acme/app/pulls': reply(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for acme:feat.' }] }) });
  await assert.rejects(gh.createPull('t', { slug: 'acme/app', head: { slug: 'acme/app', branch: 'feat' }, base: 'main', title: 'T' }, f),
    /422 Error: A pull request already exists for acme:feat\./);
});

test('myPulls searches your pull requests and the ones waiting for your review', async () => {
  const item = (n, extra = {}) => ({ number: n, title: 'T' + n, html_url: 'https://github.com/acme/app/pull/' + n, repository_url: 'https://api.github.com/repos/acme/app', state: 'open', user: { login: 'ana' }, comments: 2, updated_at: '2026-11-10T10:00:00Z', pull_request: {}, ...extra });
  const f = fakeGithub({
    'GET /search/issues?q=is%3Apr%20is%3Aopen%20archived%3Afalse%20author%3A%40me&sort=updated&order=desc&per_page=50': { items: [item(1), item(2, { draft: true })] },
    'GET /search/issues?q=is%3Apr%20is%3Aopen%20archived%3Afalse%20review-requested%3A%40me&sort=updated&order=desc&per_page=50': { items: [item(3)] },
  });
  const { mine, review } = await gh.myPulls('t', f);
  assert.deepEqual(mine.map(p => [p.number, p.state, p.repo]), [[1, 'open', 'acme/app'], [2, 'draft', 'acme/app']]);
  assert.deepEqual(review[0], { number: 3, title: 'T3', url: 'https://github.com/acme/app/pull/3', repo: 'acme/app', state: 'open', author: 'ana', comments: 2, updated: Date.parse('2026-11-10T10:00:00Z') });
});

test('issueKeysIn finds the Jira key the branch template put in the name', () => {
  assert.deepEqual(gh.issueKeysIn('CPQ-571-Display-Cost-Price'), ['CPQ-571']);
  assert.deepEqual(gh.issueKeysIn('feature/CPQ-571-display'), ['CPQ-571']);
  assert.deepEqual(gh.issueKeysIn('bug/cpq-12_fix'), ['CPQ-12']);
  assert.deepEqual(gh.issueKeysIn('main'), []);
  assert.deepEqual(gh.issueKeysIn('XCPQ571'), []);
});

test('pullText: from the Jira issue, else from the branch name', () => {
  assert.deepEqual(gh.pullText('CPQ-5-x', { key: 'CPQ-5', summary: 'Show the price', url: 'https://acme.atlassian.net/browse/CPQ-5' }),
    { title: 'CPQ-5: Show the price', body: 'Jira: [CPQ-5](https://acme.atlassian.net/browse/CPQ-5)' });
  assert.deepEqual(gh.pullText('feature/add-dark_mode', null), { title: 'Add dark mode', body: '' });
  assert.deepEqual(gh.pullText('CPQ-288-quote-approvals', null), { title: 'CPQ-288: Quote approvals', body: '' }); // Jira not connected
  assert.deepEqual(gh.pullText('feature/cpq-9', null), { title: 'CPQ-9', body: '' });
});

test('compare: commits and files of base...branch, from a fork too', async () => {
  const commit = (sha, msg) => ({ sha, commit: { message: msg, author: { name: 'Marcos', email: 'm@x', date: '2026-11-01T10:00:00Z' } } });
  const body = {
    status: 'diverged', ahead_by: 2, behind_by: 1, total_commits: 2,
    commits: [commit('a1', 'First\n\nmore'), commit('b2', 'Second')],
    files: [
      { filename: 'src/a.js', status: 'modified', additions: 3, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' },
      { filename: 'new.png', status: 'added', additions: 0, deletions: 0 },
      { filename: 'b.js', previous_filename: 'old.js', status: 'renamed', additions: 0, deletions: 0 },
    ],
  };
  const f = fakeGithub({ 'GET /repos/acme/app/compare/dev...feature/CPQ-1': body, 'GET /repos/acme/app/compare/main...me:feat': body });
  const r = await gh.compare('t', { slug: 'acme/app', base: 'dev', head: { slug: 'acme/app', branch: 'feature/CPQ-1' } }, f);
  assert.deepEqual([r.status, r.ahead, r.behind, r.total], ['diverged', 2, 1, 2]);
  assert.deepEqual(r.commits.map(c => [c.h, c.s, c.an, c.t]), [['a1', 'First', 'Marcos', Date.parse('2026-11-01T10:00:00Z') / 1000], ['b2', 'Second', 'Marcos', Date.parse('2026-11-01T10:00:00Z') / 1000]]);
  assert.deepEqual(r.files.map(x => [x.path, x.old, x.st, x.add, x.del, x.bin]), [['src/a.js', null, 'M', 3, 1, false], ['new.png', null, 'A', 0, 0, true], ['b.js', 'old.js', 'R', 0, 0, false]]);
  assert.equal(r.files[0].patch, '@@ -1 +1 @@\n-a\n+b');
  await gh.compare('t', { slug: 'acme/app', base: 'main', head: { slug: 'me/app', branch: 'feat' } }, f);
  assert.equal(f.calls[1].key, 'GET /repos/acme/app/compare/main...me:feat');
  await assert.rejects(gh.compare('t', { slug: 'acme/app', base: '../../user', head: { slug: 'acme/app', branch: 'x' } }, f), /not a branch name/);
});

test('prTemplates: the single template first, then a folder of templates; none is fine', async () => {
  const b64 = s => Buffer.from(s).toString('base64');
  const f = fakeGithub({
    'GET /repos/acme/app/contents/.github?ref=main': [{ type: 'file', name: 'PULL_REQUEST_TEMPLATE.md', path: '.github/PULL_REQUEST_TEMPLATE.md' }, { type: 'dir', name: 'workflows', path: '.github/workflows' }],
    'GET /repos/acme/app/contents/?ref=main': [{ type: 'file', name: 'README.md', path: 'README.md' }],
    'GET /repos/acme/app/contents/docs?ref=main': [{ type: 'dir', name: 'pull_request_template', path: 'docs/pull_request_template' }],
    'GET /repos/acme/app/contents/docs/pull_request_template?ref=main': [{ type: 'file', name: 'hot_fix.md', path: 'docs/pull_request_template/hot_fix.md' }, { type: 'file', name: 'notes.png', path: 'docs/pull_request_template/notes.png' }],
    'GET /repos/acme/app/contents/.github/PULL_REQUEST_TEMPLATE.md?ref=main': { content: b64('## Summary\r\n\r\n- [ ] Tested'), encoding: 'base64' },
    'GET /repos/acme/app/contents/docs/pull_request_template/hot_fix.md?ref=main': { content: b64('Hotfix for:'), encoding: 'base64' },
  });
  assert.deepEqual(await gh.prTemplates('t', 'acme/app', 'main', f), [
    { name: 'Default', path: '.github/PULL_REQUEST_TEMPLATE.md', body: '## Summary\n\n- [ ] Tested' },
    { name: 'hot fix', path: 'docs/pull_request_template/hot_fix.md', body: 'Hotfix for:' },
  ]);
  assert.deepEqual(await gh.prTemplates('t', 'acme/other', 'main', fakeGithub({})), []);
});
