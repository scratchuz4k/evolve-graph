// "Open in VS Code / terminal" command lines for WSL and Windows repositories. Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import op from '../desktop/open.js';

const WSL = { side: 'wsl', distro: 'Ubuntu', path: '/home/me/my repo' };
const WSL_ROOT = '\\\\wsl.localhost\\Ubuntu\\home\\me\\my repo';
const WIN = { side: 'windows', path: 'D:\\work\\a & b' };
const WIN_ROOT = 'D:\\work\\a & b';

test('prefs: defaults to code + Windows Terminal, keeps a custom editor', () => {
  assert.deepEqual(op.prefs(undefined), { editor: 'code', terminal: 'wt' });
  assert.deepEqual(op.prefs({ editor: ' cursor ', terminal: 'powershell' }), { editor: 'cursor', terminal: 'powershell' });
  assert.deepEqual(op.prefs({ editor: 'x\ny', terminal: 'bash' }), { editor: 'code', terminal: 'wt' });
  assert.equal(op.editorName('code'), 'VS Code');
  assert.equal(op.editorName('cursor'), 'Cursor');
  assert.equal(op.editorName('C:\\Tools\\Zed\\zed.exe'), 'zed');
});

test('target: a file in a WSL repo has a Windows path and a Linux path', () => {
  assert.deepEqual(op.target(WSL, WSL_ROOT, 'src/app.js'), { win: WSL_ROOT + '\\src\\app.js', side: '/home/me/my repo/src/app.js' });
  assert.deepEqual(op.target(WSL, WSL_ROOT, null), { win: WSL_ROOT, side: '/home/me/my repo' });
  assert.deepEqual(op.target(WIN, WIN_ROOT, 'docs/read me.md'), { win: 'D:\\work\\a & b\\docs\\read me.md', side: 'D:\\work\\a & b\\docs\\read me.md' });
});

test('target: refuses paths that could leave the repository', () => {
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'a//b', 'a\\..\\b', 'C:\\x', './a', 'a/', 'x\0y', 42, {}]) {
    assert.throws(() => op.target(WSL, WSL_ROOT, bad), /Not a file/, String(bad));
  }
  assert.throws(() => op.target(WIN, WIN_ROOT, 'C:/Windows'), /Not a file/);
  assert.throws(() => op.target(WIN, WIN_ROOT, 'file.txt:stream'), /Not a file/);
  assert.equal(op.target(WSL, WSL_ROOT, 'odd:name').side, '/home/me/my repo/odd:name'); // fine on Linux
});

test('editor: Remote-WSL form for WSL repositories', () => {
  const root = WSL.path, file = op.target(WSL, WSL_ROOT, 'src/app.js').side;
  assert.deepEqual(op.editorArgs(WSL, root, null), ['--remote', 'wsl+Ubuntu', '/home/me/my repo']);
  assert.deepEqual(op.editorArgs(WSL, root, file), ['--remote', 'wsl+Ubuntu', '/home/me/my repo', '/home/me/my repo/src/app.js']);
  assert.deepEqual(op.editorArgs(WSL, root, file, 42), ['--remote', 'wsl+Ubuntu', '/home/me/my repo', '--goto', '/home/me/my repo/src/app.js:42']);
});

test('editor: plain paths for Windows repositories', () => {
  const file = op.target(WIN, WIN_ROOT, 'src/app.js').side;
  assert.deepEqual(op.editorArgs(WIN, WIN_ROOT, null), [WIN_ROOT]);
  assert.deepEqual(op.editorArgs(WIN, WIN_ROOT, file, 7), [WIN_ROOT, '--goto', 'D:\\work\\a & b\\src\\app.js:7']);
  assert.deepEqual(op.editorArgs(WIN, WIN_ROOT, file, 0), [WIN_ROOT, file]); // no line
});

const CODE_CMD = '@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n'
  + '"%~dp0..\\Code.exe" "%~dp0..\\c4453f8ea4\\resources\\app\\out\\cli.js" %*\r\nIF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%\r\nendlocal\r\n';
const BIN = 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin';

test('parseCmdShim: what code.cmd runs', () => {
  assert.deepEqual(op.parseCmdShim(CODE_CMD, BIN), {
    exe: 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
    cli: 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\c4453f8ea4\\resources\\app\\out\\cli.js',
  });
  assert.equal(op.parseCmdShim('@echo off\r\nstart something %*\r\n', BIN), null);
});

/** fs with the given files (path -> content). */
const fakeFs = files => ({ exists: p => p in files, read: p => files[p] });

test('resolveEditor: code.cmd on PATH runs Code.exe + cli.js, no shell', () => {
  const fs = fakeFs({ [BIN + '\\code.cmd']: CODE_CMD, 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe': '' });
  const r = op.resolveEditor('code', { PATH: 'C:\\Windows;' + BIN, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, fs);
  assert.equal(r.cmd, 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe');
  assert.deepEqual(r.prefix, ['C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\c4453f8ea4\\resources\\app\\out\\cli.js']);
  assert.deepEqual(r.env, { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' });
});

test('resolveEditor: found in its install folder when PATH misses it; missing -> null', () => {
  const env = { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
  const fs = fakeFs({ [BIN + '\\code.cmd']: CODE_CMD, 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe': '' });
  assert.equal(op.resolveEditor('code', env, fs).cmd, 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe');
  assert.equal(op.resolveEditor('cursor', env, fs), null);
});

test('resolveEditor: an .exe path as is; an unknown .cmd is not run', () => {
  const fs = fakeFs({ 'C:\\Tools\\zed.exe': '', 'C:\\Tools\\ed.cmd': '@echo off\r\nnotepad %*\r\n' });
  assert.deepEqual(op.resolveEditor('C:\\Tools\\zed.exe', {}, fs), { cmd: 'C:\\Tools\\zed.exe', prefix: [], env: {} });
  assert.deepEqual(op.resolveEditor('ed', { PATH: 'C:\\Tools' }, fs), { unsupported: 'C:\\Tools\\ed.cmd' });
});

test('terminal: Windows Terminal in the distro for WSL repositories, wsl.exe console as fallback', () => {
  const [wt, wsl] = op.terminalPlans(WSL, WSL_ROOT, 'wt');
  assert.deepEqual(wt, { cmd: 'wt.exe', args: ['-d', WSL_ROOT, 'wsl.exe', '-d', 'Ubuntu', '--cd', '/home/me/my repo'] });
  assert.equal(wsl.cmd, 'cmd.exe');
  assert.deepEqual(wsl.args, ['/d', '/v:on', '/c', 'start "" wsl.exe -d !GG_DISTRO! --cd "!GG_CD!"']); // the path is never in the command line
  assert.deepEqual(wsl.env, { GG_DISTRO: 'Ubuntu', GG_CD: '/home/me/my repo' });
  assert.equal(wsl.verbatim, true);
  // Command Prompt / PowerShell picked: a WSL repo still gets a Linux shell
  assert.deepEqual(op.terminalPlans(WSL, WSL_ROOT, 'cmd'), [wsl]);
  assert.throws(() => op.terminalPlans({ ...WSL, path: '/x/"q"' }, WSL_ROOT, 'wt'), /can't be passed/);
});

test('terminal: Windows repositories, the folder as working directory for consoles', () => {
  const [wt, cmd] = op.terminalPlans(WIN, WIN_ROOT, 'wt');
  // Windows PowerShell profile: the default profile may be WSL's, which ignores -d and starts in ~
  assert.deepEqual(wt, { cmd: 'wt.exe', args: ['-p', '{61c54bbd-c2c6-5271-96e7-009a87ff44bf}', '-d', WIN_ROOT] });
  assert.deepEqual(cmd, { cmd: 'cmd.exe', args: ['/d', '/v:on', '/c', 'start "" cmd.exe /k'], verbatim: true, hide: true, cwd: WIN_ROOT });
  assert.deepEqual(op.terminalPlans(WIN, WIN_ROOT, 'cmd'), [cmd]);
  const [ps] = op.terminalPlans(WIN, WIN_ROOT, 'powershell');
  assert.deepEqual(ps.args, ['/d', '/v:on', '/c', 'start "" powershell.exe -NoExit']);
  assert.equal(ps.cwd, WIN_ROOT);
  // wt.exe splits commands at ";"
  assert.deepEqual(op.terminalPlans({ side: 'windows', path: 'D:\\a;b' }, 'D:\\a;b', 'wt')[0].args.slice(2), ['-d', 'D:\\a\\;b']);
});
