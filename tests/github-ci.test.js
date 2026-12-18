// GitHub CI status: check runs + statuses merged into one state, the per-commit cache, with the
// network faked. Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import gh from '../desktop/github.js';
import { ciDuration, ciSummary } from '../web/ci.js';

const REPO = { owner: 'acme', name: 'web-app' };
const SHA = 'a'.repeat(40), SHA2 = 'b'.repeat(40);
const run = (name, status, conclusion, started = '2026-11-11T10:00:00Z', completed = '2026-11-11T10:01:30Z') => ({
  name, status, conclusion, started_at: started, completed_at: status === 'completed' ? completed : null,
  html_url: `https://github.com/acme/web-app/actions/runs/1/job/${name}`, app: { name: 'GitHub Actions' },
});
const status = (context, state) => ({
  context, state, description: `${context} said ${state}`, target_url: `https://ci.example.com/${context}`,
  created_at: '2026-11-11T10:00:00Z', updated_at: '2026-11-11T10:02:00Z',
});

/** fetch that answers by URL: routes = {substring: body | {status}}; records every URL asked. */
function fakeFetch(routes) {
  const calls = [];
  const f = async url => {
    calls.push(url);
    const key = Object.keys(routes).find(k => url.includes(k));
    const body = key ? routes[key] : { status: 500 };
    const code = body && body.status && !body.check_runs && !body.statuses ? body.status : 200;
    return {
      ok: code === 200, status: code, statusText: code === 200 ? 'OK' : 'Error', headers: { get: () => null },
      json: async () => (typeof body === 'function' ? body() : body),
    };
  };
  f.calls = calls;
  return f;
}

test('ciRemoteRepo reads GitHub https, ssh and scp-style remotes only', () => {
  for (const url of ['https://github.com/acme/web-app.git', 'https://github.com/acme/web-app', 'https://user@github.com/acme/web-app.git',
    'git@github.com:acme/web-app.git', 'ssh://git@github.com/acme/web-app.git', 'ssh://git@github.com:22/acme/web-app']) {
    assert.deepEqual(gh.ciRemoteRepo(url), REPO, url);
  }
  assert.deepEqual(gh.ciRemoteRepo('https://github.com/acme/my.dotted.repo.git'), { owner: 'acme', name: 'my.dotted.repo' });
  for (const url of ['https://gitlab.com/acme/web-app.git', 'git@bitbucket.org:acme/web-app.git', 'https://github.com/acme', '', null, '/local/path']) {
    assert.equal(gh.ciRemoteRepo(url), null, String(url));
  }
});

test('mergeCi: a failure wins, then running, then success; neutral when only skipped', () => {
  assert.equal(gh.mergeCi([run('build', 'completed', 'success'), run('lint', 'in_progress', null)], [status('deploy', 'failure')]).state, 'failure');
  assert.equal(gh.mergeCi([run('build', 'completed', 'success'), run('lint', 'queued', null)]).state, 'pending');
  assert.equal(gh.mergeCi([run('build', 'completed', 'success')], [status('vercel', 'pending')]).state, 'pending');
  assert.equal(gh.mergeCi([run('build', 'completed', 'success'), run('docs', 'completed', 'skipped')], [status('ci', 'success')]).state, 'success');
  assert.equal(gh.mergeCi([run('docs', 'completed', 'skipped'), run('x', 'completed', 'neutral')]).state, 'neutral');
  assert.equal(gh.mergeCi([], []).state, null);
  for (const c of ['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']) {
    assert.equal(gh.mergeCi([run('t', 'completed', c)]).state, 'failure', c);
  }
  assert.equal(gh.mergeCi([], [status('jenkins', 'error')]).state, 'failure');
});

test('mergeCi lists failing checks first, with duration, label and link', () => {
  const r = gh.mergeCi(
    [run('build', 'completed', 'success'), run('test', 'completed', 'timed_out'), run('e2e', 'in_progress', null), run('docs', 'completed', 'skipped')],
    [status('circleci', 'error'), status('vercel', 'success')]);
  assert.deepEqual(r.checks.map(c => `${c.state}:${c.name}`), ['failure:circleci', 'failure:test', 'pending:e2e', 'success:build', 'success:vercel', 'neutral:docs']);
  assert.deepEqual(r.counts, { failure: 2, pending: 1, success: 2, neutral: 1 });
  const test_ = r.checks[1], e2e = r.checks[2], ci = r.checks[0];
  assert.equal(test_.duration, 90000);
  assert.equal(test_.label, 'timed out');
  assert.equal(test_.url, 'https://github.com/acme/web-app/actions/runs/1/job/test');
  assert.equal(e2e.label, 'in progress');
  assert.equal(e2e.duration, null);
  assert.equal(e2e.started, Date.parse('2026-11-11T10:00:00Z'));
  assert.deepEqual([ci.kind, ci.label, ci.url, ci.app], ['status', 'error', 'https://ci.example.com/circleci', 'circleci said error']);
});

test('commitCi asks check-runs and statuses for the commit and merges them', async () => {
  const f = fakeFetch({
    '/check-runs': { total_count: 2, check_runs: [run('build', 'completed', 'success'), run('test', 'completed', 'failure')] },
    '/status': { state: 'pending', total_count: 0, statuses: [] }, // "pending" with no statuses must not count
  });
  const r = await gh.commitCi('tok', REPO, SHA, f);
  assert.equal(r.state, 'failure');
  assert.deepEqual(f.calls, [
    `https://api.github.com/repos/acme/web-app/commits/${SHA}/check-runs?per_page=100&page=1`,
    `https://api.github.com/repos/acme/web-app/commits/${SHA}/status?per_page=100`,
  ]);
});

test('commitCi reads more pages of check runs when there are over 100', async () => {
  const many = Array.from({ length: 100 }, (_, i) => run('job' + i, 'completed', 'success'));
  let page = 0;
  const f = fakeFetch({
    '/check-runs': () => (++page === 1 ? { total_count: 101, check_runs: many } : { total_count: 101, check_runs: [run('last', 'queued', null)] }),
    '/status': { statuses: [] },
  });
  const r = await gh.commitCi('tok', REPO, SHA, f);
  assert.equal(r.checks.length, 101);
  assert.equal(r.state, 'pending');
  assert.ok(f.calls[1].endsWith('page=2'));
});

test('commitCi: unknown commit (422) or repository (404) means no checks, other errors throw', async () => {
  assert.deepEqual(await gh.commitCi('tok', REPO, SHA, fakeFetch({ '/check-runs': { status: 422 } })), { state: null, counts: null, checks: [], missing: 'commit' });
  assert.equal((await gh.commitCi('tok', REPO, SHA, fakeFetch({ '/check-runs': { status: 404 } }))).missing, 'repo');
  await assert.rejects(gh.commitCi('tok', REPO, SHA, fakeFetch({ '/check-runs': { status: 401 } })), /rejected the login/);
});

test('ciCache keeps finished results, asks again for running ones after 30 s and for none after 2 min', async () => {
  let t = 0;
  const f = fakeFetch({
    [`${SHA}/check-runs`]: { total_count: 1, check_runs: [run('build', 'completed', 'success')] },
    [`${SHA2}/check-runs`]: { total_count: 1, check_runs: [run('build', 'in_progress', null)] },
    '/status': { statuses: [] },
  });
  const cache = gh.ciCache({ fetchImpl: f, now: () => t });
  let r = await cache.get('tok', REPO, [SHA, SHA2]);
  assert.deepEqual([r[SHA].state, r[SHA2].state], ['success', 'pending']);
  assert.equal(f.calls.length, 4);
  t = 10000;
  await cache.get('tok', REPO, [SHA, SHA2]);
  assert.equal(f.calls.length, 4, 'both cached for now');
  t = 31000;
  r = await cache.get('tok', REPO, [SHA, SHA2]);
  assert.equal(f.calls.length, 6, 'only the running one is asked again');
  assert.ok(f.calls.slice(4).every(u => u.includes(SHA2)));
  t = 1e9;
  await cache.get('tok', REPO, [SHA]);
  assert.equal(f.calls.length, 6, 'finished results stay for the session');
  assert.equal(gh.ciTtl({ state: null }), 120000);
});

test('ciCache asks again after 15 s about a just-pushed commit that had no checks yet', async () => {
  let t = 0, known = false;
  const f = fakeFetch({
    '/check-runs': () => (known ? { total_count: 1, check_runs: [run('build', 'queued', null)] } : { total_count: 0, check_runs: [] }),
    '/status': { statuses: [] },
  });
  const cache = gh.ciCache({ fetchImpl: f, now: () => t });
  assert.equal((await cache.get('tok', REPO, [SHA, SHA2], [SHA]))[SHA].state, null);
  assert.equal(f.calls.length, 4);
  known = true; // the push reached GitHub and its workflow was queued
  t = 16000;
  const r = await cache.get('tok', REPO, [SHA, SHA2], [SHA]);
  assert.equal(r[SHA].state, 'pending', 'the hot commit is asked again');
  assert.equal(r[SHA2].state, null, 'the other one still waits its 2 min');
  assert.equal(f.calls.length, 6);
  assert.equal(gh.ciTtl({ state: null }, true), 15000);
  assert.equal(gh.ciTtl({ state: 'success' }, true), Infinity);
});

test('ciCache stops asking about a repository it has no access to', async () => {
  const f = fakeFetch({ '/check-runs': { status: 404 } });
  const shas = Array.from({ length: 10 }, (_, i) => String(i).repeat(40));
  const r = await gh.ciCache({ fetchImpl: f, parallel: 1 }).get('tok', REPO, shas);
  assert.equal(f.calls.length, 1);
  assert.ok(shas.every(h => r[h].missing === 'repo'));
});

test('ciCache returns what it got when some commits fail, and throws when all do', async () => {
  const f = fakeFetch({ [`${SHA2}/check-runs`]: { status: 500 }, '/check-runs': { total_count: 0, check_runs: [] }, '/status': { statuses: [] } });
  const some = await gh.ciCache({ fetchImpl: f, parallel: 1 }).get('tok', REPO, [SHA, SHA2]);
  assert.deepEqual(Object.keys(some), [SHA]);
  assert.equal(some[SHA].state, null);
  await assert.rejects(gh.ciCache({ fetchImpl: fakeFetch({ '/check-runs': { status: 500 } }) }).get('tok', REPO, [SHA]), /GitHub answered 500/);
});

test('page helpers: durations and the summary line', () => {
  assert.deepEqual([ciDuration(45000), ciDuration(185000), ciDuration(4320000), ciDuration(null)], ['45s', '3m 05s', '1h 12m', '']);
  assert.equal(ciSummary({ counts: { failure: 2, pending: 1, success: 5, neutral: 0 } }), '2 failing, 1 running, 5 passed');
  assert.equal(ciSummary(null), '');
});
