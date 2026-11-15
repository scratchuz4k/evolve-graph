'use strict';
/*
 * Open in VS Code / Open in terminal / Show in Explorer, for repositories and their files.
 * Main process only: pages send a repository (Home: one of its paths; a repo view: nothing, its
 * own repository) and a path relative to it; the command lines come from open.js and run with
 * spawn + argument arrays, detached. Settings: state.openIn = {editor, terminal}.
 */
const { BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const open = require('./open');

const IS_WIN = process.platform === 'win32';
const WHAT = new Set(['editor', 'terminal', 'explorer']);

/** Start a plan from open.js. Resolves {ok} once it started, or {ok: false, err}. */
function run({ cmd, args, cwd, env, verbatim, hide }) {
  return new Promise(resolve => {
    const e = { ...process.env };
    for (const [k, v] of Object.entries(env || {})) { if (v === '') delete e[k]; else e[k] = v; }
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: !!hide, windowsVerbatimArguments: !!verbatim, cwd, env: e });
    } catch (err) { return resolve({ ok: false, err }); }
    child.once('error', err => resolve({ ok: false, err }));
    child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
  });
}
const exists = p => { try { fs.statSync(p); return true; } catch { return false; } };

/**
 * deps: {ipcMain, shell, dialog, getState, saveState, buildMenu, locate, senderRepo, homeOf,
 *        inWorkspace, currentRepo, focusedWindow}
 */
module.exports = function setupOpen(deps) {
  const { ipcMain, shell, dialog } = deps;
  const settings = () => open.prefs(deps.getState().openIn);
  const editorLabel = () => open.editorName(settings().editor);

  function editorProgram() {
    const { editor } = settings();
    if (!IS_WIN) return { cmd: editor, prefix: [], env: {} };
    return open.resolveEditor(editor, process.env, { exists, read: f => fs.readFileSync(f, 'utf8') });
  }
  function notFound(editor) {
    const named = open.EDITORS.find(e => e.id === editor);
    return named
      ? `"${editor}" wasn't found on PATH, so ${named.label} can't be opened.\n\n`
        + (editor.startsWith('code') ? 'Install VS Code with "Add to PATH" ticked (or run "Shell Command: Install \'code\' command in PATH" in VS Code), then restart evolve-graph. ' : '')
        + 'Or choose another editor in Open → Editor.'
      : `The editor "${editor}" wasn't found. Choose another one in Open → Editor.`;
  }

  /** Open `repo` (a Home / view path) or a file in it. Resolves {ok} or {ok: false, error}. */
  async function openIn(repo, what, rel, line) {
    if (!WHAT.has(what)) return { ok: false, error: 'Unknown action.' };
    let where, t;
    try { where = deps.locate(repo); t = open.target(where, repo, rel); } catch (e) { return { ok: false, error: e.message }; }
    if (rel && !exists(t.win)) return { ok: false, error: `${rel} isn't in the working tree (deleted or moved).` };
    if (what === 'explorer') {
      if (rel) { shell.showItemInFolder(t.win); return { ok: true }; }
      const err = await shell.openPath(repo);
      return err ? { ok: false, error: err } : { ok: true };
    }
    if (what === 'editor') {
      const prog = editorProgram();
      if (!prog) return { ok: false, error: notFound(settings().editor) };
      if (prog.unsupported) return { ok: false, error: `${prog.unsupported} can't be started without a shell. Choose the editor's .exe in Open → Editor → Other…` };
      const args = open.editorArgs(where, where.side === 'wsl' ? where.path : repo, rel ? t.side : null, Number(line) || null);
      const r = await run({ cmd: prog.cmd, args: [...prog.prefix, ...args], env: prog.env, hide: true });
      if (r.ok) return r;
      return { ok: false, error: r.err.code === 'ENOENT' ? notFound(settings().editor) : `Could not start ${editorLabel()}: ${r.err.message}` };
    }
    let plans;
    try { plans = open.terminalPlans(where, repo, settings().terminal); } catch (e) { return { ok: false, error: e.message }; }
    let last = null;
    for (const p of plans) {
      const r = await run(p);
      if (r.ok) return r;
      last = r.err;
      if (r.err.code !== 'ENOENT') break; // only a missing program moves on to the next way
    }
    return { ok: false, error: `Could not open a terminal: ${last ? last.message : 'nothing to run'}` };
  }

  /** Problems (editor not on PATH, ...) get a message box: they need reading, not a toast. */
  function report(win, r) {
    if (r && !r.ok && win && !win.isDestroyed()) dialog.showMessageBox(win, { type: 'warning', title: 'evolve-graph', message: r.error });
    return r;
  }
  // from a repo view: its own repository only
  ipcMain.handle('open:repo', async (e, what, rel, line) => {
    const R = deps.senderRepo(e);
    if (!R) return null;
    return report(BrowserWindow.fromWebContents(e.sender), await openIn(R.repo, what, typeof rel === 'string' ? rel : null, line));
  });
  /** Editor name for labels, and which of `rels` exist in the working tree (repo views). */
  ipcMain.handle('open:info', (e, rels) => {
    const R = deps.senderRepo(e);
    if (!R && !deps.homeOf(e)) return null;
    const list = R && Array.isArray(rels) ? rels.slice(0, 1000) : [];
    let where = null;
    try { where = R && deps.locate(R.repo); } catch { /* reported when used */ }
    return {
      editor: editorLabel(),
      exists: list.map(rel => { try { return !!where && exists(open.target(where, R.repo, rel).win); } catch { return false; } }),
    };
  });
  // from Home: one of its repositories, or a file in it (a Sentry stack frame)
  ipcMain.handle('open:home', async (e, p, what, rel, line) => {
    const W = deps.homeOf(e);
    if (!W || !deps.inWorkspace(p)) return null;
    return report(W.win, await openIn(p, what, typeof rel === 'string' ? rel : null, typeof rel === 'string' ? line : null));
  });

  async function fromMenu(win, what) {
    const R = deps.currentRepo(win);
    if (!R) return;
    report(win, await openIn(R.repo, what, null, null));
  }
  function setPref(k, v) {
    const s = deps.getState();
    s.openIn = { ...settings(), [k]: v };
    deps.saveState();
    deps.buildMenu();
  }
  async function pickEditor(win) {
    const r = await dialog.showOpenDialog(win || undefined, {
      title: 'Choose the editor program',
      filters: IS_WIN ? [{ name: 'Programs', extensions: ['exe', 'cmd', 'bat'] }] : [],
      properties: ['openFile'],
    });
    if (!r.canceled && r.filePaths[0]) setPref('editor', r.filePaths[0]); else deps.buildMenu(); // puts the radio back
  }

  /** The "Open" menu for the app menu. */
  function menu() {
    const { editor, terminal } = settings();
    const custom = !open.EDITORS.some(x => x.id === editor);
    return {
      label: 'Open', submenu: [
        { label: `Open in ${editorLabel()}`, accelerator: 'CmdOrCtrl+Shift+E', click: (_, w) => fromMenu(w, 'editor') },
        { label: 'Open in Terminal', accelerator: 'CmdOrCtrl+Shift+T', click: (_, w) => fromMenu(w, 'terminal') },
        { label: IS_WIN ? 'Show in Explorer' : 'Show in File Manager', click: (_, w) => fromMenu(w, 'explorer') },
        { type: 'separator' },
        {
          label: 'Editor', submenu: [
            ...open.EDITORS.map(x => ({ label: `${x.label} (${x.id})`, type: 'radio', checked: editor === x.id, click: () => setPref('editor', x.id) })),
            { type: 'separator' },
            { label: custom ? `Other: ${editor}` : 'Other…', type: 'radio', checked: custom, click: (_, w) => pickEditor(w) },
          ],
        },
        ...(IS_WIN ? [{
          label: 'Terminal', submenu: open.TERMINALS.map(x => ({ label: x.label, type: 'radio', checked: terminal === x.id, click: () => setPref('terminal', x.id) })),
        }] : []),
      ],
    };
  }

  return { menu, openIn };
};
