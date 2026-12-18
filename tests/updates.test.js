// Updates of the installed app: what the bottom bar is told, with electron-updater faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import upd from '../desktop/updates.js';

/** A fake autoUpdater whose checkForUpdates runs `onCheck`. */
function setup(onCheck) {
  const updater = new EventEmitter(), sent = [], installs = [];
  updater.checks = 0;
  updater.checkForUpdates = async () => { updater.checks++; return onCheck(updater); };
  updater.quitAndInstall = (...a) => installs.push(a);
  return { updater, sent, installs, u: upd.createUpdates({ updater, send: s => sent.push(s) }) };
}
const found = up => {
  up.emit('update-available', { version: '0.3.0' });
  up.emit('download-progress', { percent: 41.2 });
  up.emit('download-progress', { percent: 41.9 }); // same whole percent: not sent again
  up.emit('update-downloaded', { version: '0.3.0' });
};

test('canUpdate: only a Windows copy that the installer put there', () => {
  const at = { packaged: true, platform: 'win32', exe: 'C:\\Apps\\eg\\evolve-graph.exe', name: 'evolve-graph' };
  const installed = p => p === 'C:\\Apps\\eg\\Uninstall evolve-graph.exe';
  assert.equal(upd.canUpdate({ ...at, exists: installed }), true);
  assert.equal(upd.canUpdate({ ...at, exists: () => false }), false, 'win-unpacked');
  assert.equal(upd.canUpdate({ ...at, packaged: false, exists: installed }), false, 'from source');
  assert.equal(upd.canUpdate({ ...at, platform: 'darwin', exists: installed }), false);
});

test('a newer version is downloaded, then waits for the restart', async () => {
  const { u, updater, sent, installs } = setup(found);
  assert.equal(updater.autoInstallOnAppQuit, true);
  u.restart();
  assert.equal(installs.length, 0, 'nothing to install yet');
  await u.check();
  assert.deepEqual(sent.map(s => [s.state, s.version, s.percent]),
    [['downloading', '0.3.0', 0], ['downloading', '0.3.0', 41], ['ready', '0.3.0', 0]]);
  await u.check();
  updater.emit('error', new Error('late'));
  assert.equal(updater.checks, 1, 'no further checks once one is ready');
  assert.equal(u.state().state, 'ready');
  u.restart();
  assert.deepEqual(installs, [[true, true]]);
});

test('automatic checks say nothing when up to date or offline', async () => {
  const none = setup(up => { up.emit('update-not-available', {}); });
  await none.u.check();
  const off = setup(up => { const e = new Error('net::ERR_INTERNET_DISCONNECTED'); up.emit('error', e); throw e; });
  await off.u.check();
  await off.u.check();
  assert.equal(off.updater.checks, 2, 'a failed check does not block the next one');
  assert.deepEqual([...none.sent, ...off.sent].filter(s => s.state !== 'idle'), []);
});

test('a check by hand says what it found', async () => {
  const none = setup(up => { up.emit('update-not-available', {}); });
  await none.u.check(true);
  assert.deepEqual(none.sent.map(s => s.state), ['checking', 'none']);
  const bad = setup(up => { const e = new Error('Cannot find latest.yml\nHeaders: {}'); up.emit('error', e); throw e; });
  await bad.u.check(true);
  assert.deepEqual(bad.sent.map(s => [s.state, s.error]), [['checking', null], ['error', 'Cannot find latest.yml']]);
});

test('a download that fails is reported once and can be tried again', async () => {
  const { u, updater, sent } = setup(up => {
    up.emit('update-available', { version: '0.3.0' });
    return { downloadPromise: Promise.reject(new Error('sha512 checksum mismatch')) };
  });
  await u.check(true);
  assert.deepEqual(sent.map(s => s.state), ['checking', 'downloading', 'error']);
  await u.check(true);
  assert.equal(updater.checks, 2);
});

test('asking by hand during an automatic check shows its result, without a second check', async () => {
  let answer;
  const { u, updater, sent } = setup(() => new Promise(r => { answer = r; }));
  const first = u.check();
  await u.check(true);
  updater.emit('update-not-available', {});
  answer(null);
  await first;
  assert.equal(updater.checks, 1);
  assert.deepEqual(sent.map(s => s.state), ['checking', 'none']);
});
