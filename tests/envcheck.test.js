// Setup checks (Home's bottom bar): parsing tool output and deciding what's required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import env from '../desktop/envcheck.js';

const { parsePython, parseGit, parseGcm, parseDistros, isStoreStub, needs, probe, buildChecks, summarize, run } = env;

const ok = out => ({ ok: true, code: 0, out, missing: false });
const notFound = { ok: false, code: null, out: 'spawn git ENOENT', missing: true };

/** A fake runImpl: answers by command line. */
const fake = table => async (cmd, args) => {
  const k = [cmd, ...args].join(' ');
  if (!(k in table)) throw new Error('unexpected command: ' + k);
  return table[k];
};
const goodWin = {
  'git --version': ok('git version 2.47.1.windows.1'),
  'python --version': ok('Python 3.12.3'),
  'git credential-manager --version': ok('2.6.1+abc'),
  'wsl.exe -l -q': ok('Ubuntu-24.04\nUbuntu\ndocker-desktop'),
};

test('parses versions', () => {
  assert.deepEqual(parsePython('Python 3.12.3'), [3, 12, 3]);
  assert.deepEqual(parsePython('Python 3.9'), [3, 9, 0]);
  assert.equal(parsePython('python3: command not found'), null);
  assert.equal(parseGit('git version 2.47.1.windows.1'), '2.47.1');
  assert.equal(parseGit("sh: 1: git: not found"), null);
  assert.equal(parseGcm(ok('2.6.1+abc')), '2.6.1');
  assert.equal(parseGcm({ ok: false, out: "git: 'credential-manager' is not a git command." }), null);
  assert.deepEqual(parseDistros(ok('Ubuntu-24.04\n\nUbuntu \n')), ['Ubuntu-24.04', 'Ubuntu']);
  assert.deepEqual(parseDistros({ ok: false, out: 'Windows Subsystem for Linux has no installed distributions.' }), []);
});

test('run decodes UTF-16 output (wsl.exe -l)', async () => {
  const execFileImpl = (cmd, args, opts, cb) => cb(null, Buffer.from('Ubuntu\r\n', 'utf16le'), Buffer.alloc(0));
  const r = await run('wsl.exe', ['-l', '-q'], { execFileImpl });
  assert.deepEqual(parseDistros(r), ['Ubuntu']);
  const missing = await run('nope', [], { execFileImpl: (c, a, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' }), null, null) });
  assert.equal(missing.missing, true);
});

test('needs: Windows Python unless every repository is in WSL', () => {
  assert.deepEqual(needs([]), { windows: true, distros: [] });
  assert.deepEqual(needs([{ side: 'wsl', distro: 'Ubuntu' }, { side: 'wsl', distro: 'ubuntu' }]), { windows: false, distros: ['Ubuntu'] });
  assert.deepEqual(needs([{ side: 'windows' }, { side: 'wsl', distro: 'Ubuntu' }]), { windows: true, distros: ['Ubuntu'] });
});

test('all good on Windows: nothing counted', async () => {
  const need = { windows: true, distros: [] };
  const p = await probe({ platform: 'win32', python: 'python', runImpl: fake(goodWin) });
  const checks = buildChecks(p, need);
  assert.deepEqual(checks.map(c => [c.id, c.ok, c.required]), [['git', true, true], ['python', true, true], ['gcm', true, false], ['wsl', true, false]]);
  assert.deepEqual(summarize(checks), { count: 0, key: '' });
});

test('Microsoft Store python stub and missing git are counted', async () => {
  const p = await probe({
    platform: 'win32', python: 'python', runImpl: fake({
      ...goodWin,
      'git --version': notFound,
      'git credential-manager --version': notFound,
      'python --version': { ok: false, code: 9009, out: 'Python was not found; run without arguments to install from the Microsoft Store', missing: false },
    }),
  });
  assert.equal(isStoreStub(p.py), true);
  const checks = buildChecks(p, { windows: true, distros: [] });
  const py = checks.find(c => c.id === 'python');
  assert.match(py.detail, /Microsoft Store/);
  assert.ok(py.link);
  assert.deepEqual(summarize(checks), { count: 2, key: 'git,python' });
});

test('old Python is a problem; Windows Python is optional when all repos are in WSL', async () => {
  const p = await probe({
    platform: 'win32', python: 'python', distros: ['Ubuntu'], runImpl: fake({
      ...goodWin,
      'python --version': ok('Python 3.6.8'),
      'wsl.exe -d Ubuntu -- git --version': ok('git version 2.43.0'),
      'wsl.exe -d Ubuntu -- python3 --version': ok('Python 3.12.3'),
    }),
  });
  const checks = buildChecks(p, { windows: false, distros: ['Ubuntu'] });
  const py = checks.find(c => c.id === 'python');
  assert.equal(py.ok, false);
  assert.equal(py.required, false);
  assert.match(py.detail, /too old.*Only needed for repositories on a Windows drive/);
  assert.deepEqual(checks.find(c => c.id === 'wsl:ubuntu'), {
    id: 'wsl:ubuntu', title: 'WSL · Ubuntu', required: true, ok: true, detail: 'git 2.43.0 · Python 3.12.3', fix: '', link: null,
  });
  assert.equal(summarize(checks).count, 0);
});

test('WSL distro without python3, and a distro that is gone', async () => {
  const p = await probe({
    platform: 'win32', python: 'python', distros: ['Ubuntu', 'Debian'], runImpl: fake({
      ...goodWin,
      'wsl.exe -d Ubuntu -- git --version': ok('git version 2.43.0'),
      'wsl.exe -d Ubuntu -- python3 --version': { ok: false, code: 127, out: 'sh: 1: python3: not found', missing: false },
    }),
  });
  const checks = buildChecks(p, { windows: false, distros: ['Ubuntu', 'Debian'] });
  const u = checks.find(c => c.id === 'wsl:ubuntu'), d = checks.find(c => c.id === 'wsl:debian');
  assert.equal(u.detail, 'Missing inside Ubuntu: python3.');
  assert.match(u.fix, /sudo apt install git python3/);
  assert.match(d.detail, /isn't installed \(installed: Ubuntu-24.04, Ubuntu, docker-desktop\)/);
  assert.equal(checks.some(c => c.id === 'wsl'), false);
  assert.deepEqual(summarize(checks), { count: 2, key: 'wsl:debian,wsl:ubuntu' });
});

test('macOS / Linux: just git and python3', async () => {
  const p = await probe({ platform: 'darwin', runImpl: fake({ 'git --version': ok('git version 2.39.5 (Apple Git-154)'), 'python3 --version': ok('Python 3.13.1') }) });
  const checks = buildChecks(p, { windows: true, distros: [] });
  assert.deepEqual(checks.map(c => [c.id, c.ok]), [['git', true], ['python', true]]);
});
