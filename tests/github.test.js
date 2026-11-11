// GitHub sign-in logic with GitHub and git faked (no network). Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import gh from '../desktop/github.js';

/** fetch that answers the queued JSON bodies in order and records what was asked. */
function fakeFetch(...bodies) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, body: opts && opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : null });
    const body = bodies.shift();
    return { ok: true, status: 200, statusText: 'OK', headers: { get: () => null }, json: async () => body };
  };
  f.calls = calls;
  return f;
}
const START = { deviceCode: 'dev123', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 };

test('deviceStart asks for a code with the repo scope', async () => {
  const f = fakeFetch({ device_code: 'dev123', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
  const s = await gh.deviceStart('Ov23liCLIENTID000000', f);
  assert.deepEqual(s, START);
  assert.equal(f.calls[0].url, 'https://github.com/login/device/code');
  assert.deepEqual(f.calls[0].body, { client_id: 'Ov23liCLIENTID000000', scope: 'repo' });
});

test('deviceStart explains a wrong client ID', async () => {
  await assert.rejects(gh.deviceStart('x'.repeat(20), fakeFetch({ error: 'incorrect_client_credentials' })), /doesn't know that Client ID/);
});

test('devicePoll waits while pending, slows down when told, then returns the token', async () => {
  const waits = [];
  const f = fakeFetch({ error: 'authorization_pending' }, { error: 'slow_down', interval: 10 }, { access_token: 'gho_token' });
  const token = await gh.devicePoll('cid', START, { fetchImpl: f, sleep: async ms => { waits.push(ms); } });
  assert.equal(token, 'gho_token');
  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.equal(f.calls[0].body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  assert.equal(f.calls[0].body.device_code, 'dev123');
});

test('devicePoll stops on denial, disabled device flow, or cancel', async () => {
  const quick = { sleep: async () => {} };
  await assert.rejects(gh.devicePoll('cid', START, { ...quick, fetchImpl: fakeFetch({ error: 'access_denied' }) }), /cancelled the authorization/);
  await assert.rejects(gh.devicePoll('cid', START, { ...quick, fetchImpl: fakeFetch({ error: 'device_flow_disabled' }) }), /Enable Device Flow/);
  await assert.rejects(gh.devicePoll('cid', START, { ...quick, signal: { cancelled: true }, fetchImpl: fakeFetch() }), /cancelled/);
});

/** spawn that answers like `git credential fill` would. */
function fakeGit(stdout, code = 0) {
  const seen = {};
  const run = (cmd, args) => {
    Object.assign(seen, { cmd, args });
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    c.stdin = { end: input => { seen.input = input; setImmediate(() => { c.stdout.emit('data', stdout); c.emit('close', code); }); } };
    return c;
  };
  run.seen = seen;
  return run;
}

test("gitCredentialToken reads the password git's credential helper returns", async () => {
  const run = fakeGit('protocol=https\nhost=github.com\nusername=marcos\npassword=gho_fromGCM\n');
  assert.equal(await gh.gitCredentialToken(run), 'gho_fromGCM');
  assert.deepEqual([run.seen.cmd, run.seen.args], ['git', ['credential', 'fill']]);
  assert.equal(run.seen.input, 'protocol=https\nhost=github.com\n\n');
});

test('gitCredentialToken explains when git has no GitHub login', async () => {
  await assert.rejects(gh.gitCredentialToken(fakeGit('', 128)), /no GitHub login stored yet/);
});
