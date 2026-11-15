// Sentry logic with Sentry faked (no network). Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sentry from '../desktop/sentry.js';

function fakeFetch(...answers) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    const [status, body, link] = answers.shift();
    return { ok: status < 400, status, statusText: 'X', headers: { get: h => (h === 'link' ? link || null : null) }, json: async () => body };
  };
  f.calls = calls;
  return f;
}
const CREDS = { region: 'https://us.sentry.io', org: 'acme', token: 'sntryu_tok' };

test('normalizeHost defaults to sentry.io and keeps self-hosted addresses', () => {
  assert.equal(sentry.normalizeHost(''), 'https://sentry.io');
  assert.equal(sentry.normalizeHost('sentry.io'), 'https://sentry.io');
  assert.equal(sentry.normalizeHost('https://acme.sentry.io/issues/?project=1'), 'https://sentry.io');
  assert.equal(sentry.normalizeHost('Sentry.Acme.com'), 'https://sentry.acme.com');
  assert.equal(sentry.normalizeHost('http://localhost:9000'), 'http://localhost:9000');
  assert.throws(() => sentry.normalizeHost('http://sentry.acme.com'), /https/);
});

test('regionFor only sends the token to sentry.io region hosts', () => {
  assert.equal(sentry.regionFor('https://sentry.io', 'https://de.sentry.io'), 'https://de.sentry.io');
  assert.equal(sentry.regionFor('https://sentry.io', 'https://evil.example.com'), 'https://sentry.io');
  assert.equal(sentry.regionFor('https://sentry.io', 'http://us.sentry.io'), 'https://sentry.io');
  assert.equal(sentry.regionFor('https://sentry.acme.com', 'https://other.acme.com'), 'https://sentry.acme.com');
  assert.equal(sentry.regionFor('https://sentry.io', ''), 'https://sentry.io');
});

test('nextCursor reads Sentry pagination', () => {
  const link = '<https://sentry.io/api/0/x/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", '
    + '<https://sentry.io/api/0/x/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"';
  assert.equal(sentry.nextCursor(link), '0:100:0');
  assert.equal(sentry.nextCursor(link.replace('results="true"', 'results="false"')), null);
  assert.equal(sentry.nextCursor(null), null);
});

test('whoami needs a personal token and lists organizations with their regions', async () => {
  const f = fakeFetch(
    [200, { user: { name: 'Marcos', email: 'm@acme.io' } }],
    [200, [{ slug: 'acme', name: 'Acme', links: { regionUrl: 'https://us.sentry.io' } }]],
  );
  assert.deepEqual(await sentry.whoami('https://sentry.io', 'sntryu_tok', f), {
    name: 'Marcos', email: 'm@acme.io', orgs: [{ slug: 'acme', name: 'Acme', region: 'https://us.sentry.io' }],
  });
  assert.equal(f.calls[0].url, 'https://sentry.io/api/0/');
  assert.equal(f.calls[0].auth, 'Bearer sntryu_tok');
  assert.equal(f.calls[1].url, 'https://sentry.io/api/0/organizations/?member=1');
  await assert.rejects(sentry.whoami('https://sentry.io', 't', fakeFetch([200, { auth: {} }])), /isn't a personal one/);
  await assert.rejects(sentry.whoami('https://sentry.io', 't', fakeFetch([401, {}])), /didn't accept/);
  await assert.rejects(sentry.whoami('https://sentry.io', 't', fakeFetch([200, { user: {} }], [200, []])), /any organization/);
});

test('projects follows every page', async () => {
  const f = fakeFetch(
    [200, [{ id: 2, slug: 'web', name: 'Web' }], '<x>; rel="next"; results="true"; cursor="0:100:0"'],
    [200, [{ id: 1, slug: 'api', name: 'API', platform: 'php-laravel' }]],
  );
  assert.deepEqual(await sentry.projects(CREDS, f), [
    { id: '1', slug: 'api', name: 'API', platform: 'php-laravel' },
    { id: '2', slug: 'web', name: 'Web', platform: '' },
  ]);
  assert.equal(f.calls[0].url, 'https://us.sentry.io/api/0/organizations/acme/projects/');
  assert.equal(f.calls[1].url, 'https://us.sentry.io/api/0/organizations/acme/projects/?cursor=0%3A100%3A0');
});

test('issues asks for unresolved ones of the given projects and maps them', async () => {
  const f = fakeFetch([200, [{
    id: '42', shortId: 'API-1A', title: 'ErrorException: Undefined array key "id"', culprit: 'App\\Http\\Controllers\\QuoteController@show',
    level: 'error', status: 'unresolved', substatus: 'new', isUnhandled: true, count: '17', userCount: 3,
    firstSeen: '2026-11-14T10:00:00Z', lastSeen: '2026-11-15T09:00:00Z', permalink: 'https://acme.sentry.io/issues/42/',
    metadata: { type: 'ErrorException', value: 'Undefined array key "id"' },
    project: { id: '1', slug: 'api', name: 'API' }, stats: { '24h': [[1, 0], [2, 5]] },
  }]]);
  const [i] = await sentry.issues(CREDS, { projectIds: ['1'] }, f);
  assert.equal(i.id, '42');
  assert.equal(i.count, 17);
  assert.equal(i.users, 3);
  assert.equal(i.substatus, 'new');
  assert.equal(i.unhandled, true);
  assert.deepEqual(i.trend, [0, 5]);
  assert.deepEqual(i.project, { id: '1', slug: 'api', name: 'API' });
  assert.equal(i.lastSeen, Date.parse('2026-11-15T09:00:00Z'));
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, '/api/0/organizations/acme/issues/');
  assert.equal(u.searchParams.get('query'), 'is:unresolved');
  assert.deepEqual(u.searchParams.getAll('project'), ['1']);
  const g = fakeFetch([200, []]);
  await sentry.issues(CREDS, {}, g);
  assert.deepEqual(new URL(g.calls[0].url).searchParams.getAll('project'), ['-1']); // every project
});

test('issueDetail maps the latest event: exceptions, frames newest first, crumbs, request, tags', async () => {
  const f = fakeFetch(
    [200, { id: '42', title: 'boom', firstRelease: { version: 'abc123' }, lastRelease: null, project: { id: '1', slug: 'api' } }],
    [200, {
      eventID: 'e1', dateCreated: '2026-11-15T09:00:00Z',
      entries: [
        { type: 'exception', data: { values: [
          { type: 'PDOException', value: 'cause', stacktrace: { frames: [] } },
          { type: 'ErrorException', value: 'boom', mechanism: { handled: false }, stacktrace: { frames: [
            { filename: '/vendor/laravel/framework/src/Pipeline.php', function: 'handle', lineNo: 10, inApp: false },
            { filename: '/app/Http/Controllers/QuoteController.php', absPath: '/var/www/html/app/Http/Controllers/QuoteController.php',
              function: 'show', lineNo: 31, inApp: true, context: [[30, '  $a = [];'], [31, '  return $a["id"];']] },
          ] } },
        ] } },
        { type: 'breadcrumbs', data: { values: [{ timestamp: '2026-11-15T08:59:59Z', category: 'db.sql.query', message: 'select 1' }] } },
        { type: 'request', data: { method: 'GET', url: 'https://app.acme.io/quotes/7' } },
      ],
      tags: [{ key: 'environment', value: 'production' }, { key: 'release', value: 'abc123' }],
      user: { id: '9', email: 'c@acme.io' },
    }],
  );
  const d = await sentry.issueDetail(CREDS, '42', f);
  assert.equal(d.firstRelease, 'abc123');
  assert.equal(d.event.exceptions[0].type, 'ErrorException'); // the thrown one first, its cause after
  assert.equal(d.event.exceptions[0].handled, false);
  const top = d.event.exceptions[0].frames[0];
  assert.equal(top.file, '/app/Http/Controllers/QuoteController.php');
  assert.equal(top.line, 31);
  assert.equal(top.inApp, true);
  assert.deepEqual(top.context[1], [31, '  return $a["id"];']);
  assert.equal(d.event.breadcrumbs[0].category, 'db.sql.query');
  assert.deepEqual(d.event.request, { method: 'GET', url: 'https://app.acme.io/quotes/7' });
  assert.equal(d.event.environment, 'production');
  assert.equal(d.event.release, 'abc123');
  assert.equal(f.calls[0].url, 'https://us.sentry.io/api/0/organizations/acme/issues/42/');
  assert.equal(f.calls[1].url, 'https://us.sentry.io/api/0/organizations/acme/issues/42/events/latest/');
  await assert.rejects(sentry.issueDetail(CREDS, '../x'), /not a Sentry issue id/);
});

test('issueDetail falls back to the older paths and copes with no event', async () => {
  const f = fakeFetch([404, {}], [404, {}], [200, { id: '42', title: 'old' }], [404, {}]);
  const d = await sentry.issueDetail(CREDS, '42', f);
  assert.equal(d.title, 'old');
  assert.equal(d.event, null);
  assert.ok(f.calls.some(c => c.url === 'https://us.sentry.io/api/0/issues/42/'));
});

test('setStatus sends the right body', async () => {
  const f = fakeFetch([200, { status: 'resolved' }], [200, { status: 'ignored' }]);
  assert.deepEqual(await sentry.setStatus(CREDS, '42', 'resolveNext', f), { status: 'resolved' });
  assert.equal(f.calls[0].method, 'PUT');
  assert.deepEqual(f.calls[0].body, { status: 'resolved', statusDetails: { inNextRelease: true } });
  await sentry.setStatus(CREDS, '42', 'ignore', f);
  assert.equal(f.calls[1].body.status, 'ignored');
  await assert.rejects(sentry.setStatus(CREDS, '42', 'delete'), /Unknown action/);
});

test('pathCandidates tries the path from the root, then with leading folders dropped', () => {
  assert.deepEqual(sentry.pathCandidates('/app/Http/Kernel.php').slice(0, 2), ['app/Http/Kernel.php', 'Http/Kernel.php']);
  const c = sentry.pathCandidates('app/Http/Kernel.php', '/var/www/html/app/Http/Kernel.php');
  assert.equal(c[0], 'app/Http/Kernel.php');
  assert.ok(c.includes('html/app/Http/Kernel.php'));
  assert.deepEqual(sentry.pathCandidates('C:\\sites\\app\\x.php').slice(0, 2), ['sites/app/x.php', 'app/x.php']);
  assert.deepEqual(sentry.pathCandidates('/a/../etc/passwd'), []);
  assert.deepEqual(sentry.pathCandidates(''), []);
});

test('framePath drops what JavaScript bundlers put around a path', () => {
  assert.equal(sentry.framePath('webpack:///./resources/js/app.js'), '/./resources/js/app.js');
  assert.equal(sentry.framePath('webpack://cpq-web/./src/main.ts'), 'cpq-web//./src/main.ts');
  assert.equal(sentry.framePath('app:///build/assets/app.js?v=3'), '/build/assets/app.js');
  assert.equal(sentry.framePath('https://app.acme.io/js/app.js#x'), '/js/app.js');
  assert.equal(sentry.framePath('~/src/x.js'), 'src/x.js');
  assert.equal(sentry.framePath('/app/Http/Kernel.php'), '/app/Http/Kernel.php');
  assert.equal(sentry.pathCandidates('webpack:///./resources/js/app.js')[0], 'resources/js/app.js');
  assert.deepEqual(sentry.pathCandidates('webpack://cpq-web/./src/main.ts').slice(0, 2), ['cpq-web/src/main.ts', 'src/main.ts']);
});

test('guessRepo: same name first, else the repository whose name starts the project', () => {
  const repos = [
    { path: 'D:\\cpq', names: ['cpq', 'cpq'] },
    { path: 'D:\\cpq-api', names: ['cpq-api', ''] },
    { path: 'D:\\shop', names: ['shop', 'Storefront.git'] },
  ];
  assert.equal(sentry.guessRepo({ slug: 'cpq-api', name: 'CPQ API' }, repos).path, 'D:\\cpq-api');
  assert.equal(sentry.guessRepo({ slug: 'cpq-web', name: 'CPQ Web' }, repos).path, 'D:\\cpq'); // backend + frontend in one repo
  assert.equal(sentry.guessRepo({ slug: 'cpq_frontend', name: '' }, repos).path, 'D:\\cpq');
  assert.equal(sentry.guessRepo({ slug: 'web', name: 'Storefront' }, repos).path, 'D:\\shop'); // by its remote
  assert.equal(sentry.guessRepo({ slug: 'billing', name: 'Billing' }, repos), null);
  assert.equal(sentry.guessRepo({ slug: 'cpqx', name: '' }, repos), null); // a prefix only counts up to a "-"
});
