'use strict';
/*
 * "Open in VS Code" / "Open in terminal": the command lines, as plain data (no spawning here, so
 * they can be tested). launch.js runs them with child_process.spawn and argument arrays.
 *
 * `where` is main.js's locate(repo): {side: 'wsl', distro, path: '/linux/path'} for a repo under
 * \\wsl.localhost\<distro>\ (or \\wsl$\), {side: 'windows', path} for a drive path, {side: 'native'}
 * on macOS / Linux.
 *   VS Code, WSL repo:       code --remote wsl+<distro> /linux/repo [--goto /linux/repo/file:line]
 *   VS Code, Windows repo:   code D:\repo [--goto D:\repo\file:line]
 *   terminal, WSL repo:      wt.exe -d \\wsl.localhost\<distro>\repo wsl.exe -d <distro> --cd /linux/repo
 *   terminal, Windows repo:  wt.exe -p <Windows PowerShell profile> -d D:\repo
 * Without Windows Terminal (or with Command Prompt / PowerShell picked) a console window is opened
 * with `cmd.exe /c start`: its command line is a fixed string and the folder comes in as the working
 * directory (Windows) or through environment variables read with delayed expansion (WSL), so no
 * path is ever parsed by cmd.
 */
const path = require('node:path');

const EDITORS = [
  { id: 'code', label: 'VS Code' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'code-insiders', label: 'VS Code Insiders' },
  { id: 'windsurf', label: 'Windsurf' },
];
const TERMINALS = [
  { id: 'wt', label: 'Windows Terminal' },
  { id: 'cmd', label: 'Command Prompt' },
  { id: 'powershell', label: 'PowerShell' },
];

/** Saved settings, with defaults for anything missing or odd. */
function prefs(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  const editor = typeof s.editor === 'string' && s.editor.trim() && !/[\0\r\n]/.test(s.editor) ? s.editor.trim() : 'code';
  const terminal = TERMINALS.some(t => t.id === s.terminal) ? s.terminal : 'wt';
  return { editor, terminal };
}
/** "VS Code" for code, "Cursor" for cursor, else the program's name (C:\x\Zed.exe -> Zed). */
function editorName(editor) {
  const e = EDITORS.find(x => x.id === editor);
  if (e) return e.label;
  const base = path.win32.basename(path.posix.basename(editor)).replace(/\.(exe|cmd|bat|com)$/i, '');
  return base || editor;
}

/**
 * A file inside the repository, from the path git reports (relative, "/"-separated).
 * Returns {win, side}: the path for Windows (Explorer, existence checks) and for the side that
 * runs the editor (the Linux path for WSL). Throws on anything that could leave the repository.
 */
function target(where, root, rel) {
  if (rel == null || rel === '') return { win: root, side: where.path };
  if (typeof rel !== 'string' || rel.length > 4096 || /[\0\\]/.test(rel)) throw new Error('Not a file in this repository.');
  const parts = rel.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) throw new Error('Not a file in this repository.');
  if (where.side === 'windows' && parts.some(p => /[:*?"<>|]/.test(p))) throw new Error('Not a file in this repository.');
  const sep = where.side === 'native' ? path.posix.sep : '\\';
  const win = root.replace(/[\\/]+$/, '') + sep + parts.join(sep);
  const side = where.side === 'wsl' ? where.path.replace(/\/+$/, '') + '/' + rel : win;
  return { win, side };
}

/** Editor arguments: open the repository folder, and the file (at a line) when given. */
function editorArgs(where, root, file, line) {
  const at = file ? (Number.isInteger(line) && line > 0 ? ['--goto', `${file}:${line}`] : [file]) : [];
  if (where.side === 'wsl') return ['--remote', `wsl+${where.distro}`, root, ...at];
  return [root, ...at];
}

/**
 * VS Code, Cursor & co. put a `code.cmd` on PATH that runs
 *   "%~dp0..\Code.exe" "%~dp0..\<hash>\resources\app\out\cli.js" %*
 * with ELECTRON_RUN_AS_NODE=1. A .cmd can only be started through cmd.exe, so we run what it
 * runs instead. Returns {exe, cli} or null when the file looks different.
 */
function parseCmdShim(text, dir) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*"%~dp0([^"%]+\.exe)"\s+"%~dp0([^"%]+\.js)"\s+%\*\s*$/i.exec(line);
    if (m) return { exe: path.win32.join(dir, m[1]), cli: path.win32.join(dir, m[2]) };
  }
  return null;
}

/** Folders the usual editors install their command into, for when PATH doesn't have it yet. */
function knownDirs(name, env) {
  const local = env.LOCALAPPDATA, pf = env.ProgramFiles;
  const app = { code: 'Microsoft VS Code', 'code-insiders': 'Microsoft VS Code Insiders', cursor: 'cursor\\resources\\app', windsurf: 'Windsurf' }[name.toLowerCase()];
  if (!app) return [];
  const dirs = [];
  if (local) dirs.push(path.win32.join(local, 'Programs', app, 'bin'));
  if (pf) dirs.push(path.win32.join(pf, app, 'bin'));
  return dirs;
}

/**
 * How to start the editor program `name` on Windows (a command like "code" or a full path):
 * {cmd, prefix, env} to spawn as cmd [...prefix, ...args], {unsupported: file} for a .cmd/.bat we
 * can't run without a shell, or null when it isn't found. fs is {exists(p), read(p)}.
 */
function resolveEditor(name, env, fs) {
  const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase());
  const hasExt = /\.[a-z0-9]+$/i.test(path.win32.basename(name));
  const names = hasExt ? [name] : exts.map(e => name + e);
  let files;
  if (/[\\/]/.test(name)) files = names;
  else {
    const dirs = [...(env.PATH || env.Path || '').split(';').filter(Boolean), ...knownDirs(name, env)];
    files = dirs.flatMap(d => names.map(n => path.win32.join(d.replace(/^"|"$/g, ''), n)));
  }
  for (const f of files) {
    if (!fs.exists(f)) continue;
    const ext = path.win32.extname(f).toLowerCase();
    if (ext === '.exe' || ext === '.com') return { cmd: f, prefix: [], env: {} };
    if (ext === '.cmd' || ext === '.bat') {
      let shim = null;
      try { shim = parseCmdShim(fs.read(f), path.win32.dirname(f)); } catch { /* unreadable */ }
      if (shim && fs.exists(shim.exe)) return { cmd: shim.exe, prefix: [shim.cli], env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' } };
      return { unsupported: f };
    }
  }
  return null;
}

/** wt.exe reads ";" as "next command": escape it in arguments. */
const wtArg = s => s.replace(/;/g, '\\;');
/** A new console window via `cmd.exe /c start`, with a fixed command line (see the top). */
const consoleStart = (line, opts = {}) => ({
  cmd: 'cmd.exe', args: ['/d', '/v:on', '/c', `start "" ${line}`], verbatim: true, hide: true, ...opts,
});

/**
 * Ways to open a terminal at the repository, best first: launch.js tries the next one when a
 * program isn't there (no Windows Terminal: a console window instead).
 * Each: {cmd, args, cwd?, env?, verbatim?, hide?}.
 */
function terminalPlans(where, root, terminal) {
  if (where.side === 'native') {
    return process.platform === 'darwin'
      ? [{ cmd: 'open', args: ['-a', 'Terminal', root] }]
      : [{ cmd: 'x-terminal-emulator', args: [], cwd: root }, { cmd: 'gnome-terminal', args: [], cwd: root }, { cmd: 'xterm', args: [], cwd: root }];
  }
  if (where.side === 'wsl') {
    if (/["\r\n\0]/.test(where.path) || !/^[\w.-]+$/.test(where.distro)) throw new Error("This folder's name can't be passed to a terminal.");
    // the distro name unquoted: `wsl.exe -d "Ubuntu"` started this way exits at once (the name is [\w.-] only)
    const wsl = consoleStart('wsl.exe -d !GG_DISTRO! --cd "!GG_CD!"', { env: { GG_DISTRO: where.distro, GG_CD: where.path } });
    const wt = { cmd: 'wt.exe', args: ['-d', wtArg(root), 'wsl.exe', '-d', where.distro, '--cd', wtArg(where.path)] };
    return terminal === 'wt' ? [wt, wsl] : [wsl];
  }
  const cmd = consoleStart('cmd.exe /k', { cwd: root });
  const ps = consoleStart('powershell.exe -NoExit', { cwd: root });
  if (terminal === 'cmd') return [cmd];
  if (terminal === 'powershell') return [ps];
  // its built-in Windows PowerShell profile: the default profile may be a WSL one, which starts in ~
  return [{ cmd: 'wt.exe', args: ['-p', WT_POWERSHELL, '-d', wtArg(root)] }, cmd];
}
/** Windows Terminal's generated "Windows PowerShell" profile (the same id on every install). */
const WT_POWERSHELL = '{61c54bbd-c2c6-5271-96e7-009a87ff44bf}';

module.exports = { EDITORS, TERMINALS, prefs, editorName, target, editorArgs, parseCmdShim, resolveEditor, terminalPlans };
