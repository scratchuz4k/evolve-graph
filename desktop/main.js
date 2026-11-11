'use strict';
/*
 * git-graph desktop shell.
 *
 * A window holds tabs. Each tab shows one repository in its own WebContentsView and owns one
 * git-graph server process, started next to the repository's files:
 *   - repo inside WSL (\\wsl.localhost\<distro>\...)  ->  wsl.exe -d <distro> -- python3 server.py
 *   - repo on a Windows drive (D:\...)                ->  python server.py   (Git for Windows)
 *   - macOS / Linux                                   ->  python3 server.py
 * Each git reads only its own filesystem, so it stays fast and its status correct.
 * Servers run with --exit-with-stdin: closing a tab closes the server's stdin and it exits.
 */
const { app, BrowserWindow, WebContentsView, dialog, ipcMain, Menu, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const DEV = process.argv.includes('--dev');
// GG_SMOKE="repoA;repoB": open each in a tab, report what loaded (and page errors), quit.
const SMOKE = process.env.GG_SMOKE ? process.env.GG_SMOKE.split(';').filter(Boolean) : null;
const REPO_ARG = (process.argv.find(a => a.startsWith('--repo=')) || '').slice(7) || null;
const PROJECT = path.resolve(__dirname, '..'); // folder holding server.py and web/
const ICON = path.join(PROJECT, 'web', 'icon-512.png');
const WSL_UNC = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/i;
const WIN_PYTHON = process.env.GG_PYTHON || 'python';
const START_TIMEOUT = 30000;
const TAB_BAR = 36; // px, keep in sync with tabs.html

// ------------------------------------------------------------------ persisted state

let state = { recent: [], bounds: null, maximized: false, session: null };
const stateFile = () => path.join(app.getPath('userData'), 'state.json');
function loadState() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; } catch { /* first run */ }
}
function saveState() {
  if (SMOKE) return; // a smoke run must not change the user's tabs or recent list
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  } catch { /* not fatal */ }
}
function addRecent(p) {
  state.recent = [p, ...state.recent.filter(x => x.toLowerCase() !== p.toLowerCase())].slice(0, 12);
  saveState();
}
/** Remember the window's tabs so they come back on the next start. */
function saveSession(W) {
  const open = W.tabs.filter(t => t.repo);
  state.session = { tabs: open.map(t => t.repo), active: Math.max(0, open.findIndex(t => t.id === W.active)) };
  saveState();
}

// ------------------------------------------------------------------ where servers run

/** Where a repository lives, and so where its server runs: wsl, windows or native. */
function locate(p) {
  if (!IS_WIN) return { side: 'native', path: p };
  const m = WSL_UNC.exec(p);
  if (m) return { side: 'wsl', distro: m[1], path: m[2].replace(/\\/g, '/') || '/' };
  return { side: 'windows', path: p };
}
/** server.py as the side that runs it sees it. */
function serverScript(where) {
  const p = path.join(PROJECT, 'server.py');
  if (where.side !== 'wsl') return p;
  const m = WSL_UNC.exec(p);
  if (m) {
    if (m[1].toLowerCase() !== where.distro.toLowerCase()) {
      throw new Error(`The repository is in WSL distro "${where.distro}" but git-graph is installed in "${m[1]}". `
        + 'Install git-graph on a Windows drive to use it with every distro.');
    }
    return m[2].replace(/\\/g, '/');
  }
  const d = /^([a-z]):\\(.*)$/i.exec(p);
  if (d) return `/mnt/${d[1].toLowerCase()}/${d[2].replace(/\\/g, '/')}`;
  throw new Error(`WSL can't reach ${p}.`);
}
function defaultOpenDir() {
  if (state.recent[0]) return path.dirname(state.recent[0]);
  return IS_WIN ? '\\\\wsl.localhost\\' : app.getPath('home');
}

const decode = b => { const s = b.toString('utf8'); return s.includes('\u0000') ? b.toString('utf16le') : s; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try { child.stdin.end(); } catch { /* already closed */ }
  setTimeout(() => { if (child.exitCode === null) child.kill(); }, 2000);
}

/** Start a server for `repo`. Resolves {child, url} once its API answers from here. */
function startServer(repo) {
  return new Promise((resolve, reject) => {
    let where, script;
    try { where = locate(repo); script = serverScript(where); } catch (e) { return reject(e); }
    const args = ['-u', script, where.path, '--no-open', '--port', '0', '--exit-with-stdin', ...(DEV ? ['--dev'] : [])];
    const opts = { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } };
    const child = where.side === 'wsl'
      ? spawn('wsl.exe', ['-d', where.distro, '--', 'python3', ...args], opts)
      : spawn(IS_WIN ? WIN_PYTHON : 'python3', args, opts);
    let out = '', err = '', settled = false;
    const fail = msg => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopServer(child);
      reject(new Error(msg));
    };
    const timer = setTimeout(() => fail('The git-graph server did not start in time.\n' + err), START_TIMEOUT);
    child.stderr.on('data', d => { err += decode(d); if (DEV) process.stderr.write(decode(d)); });
    child.stdout.on('data', async d => {
      out += decode(d);
      if (DEV) process.stdout.write(decode(d));
      const m = /-> http:\/\/localhost:(\d+)\//.exec(out);
      if (!m || child.gotPort) return;
      child.gotPort = true;
      // WSL forwards the port to Windows a few hundred ms after it opens: wait until it answers.
      const url = `http://127.0.0.1:${m[1]}/`;
      for (let i = 0; i < 80 && !settled; i++) {
        try {
          const res = await fetch(url + 'api/state');
          if (res.ok) { settled = true; clearTimeout(timer); return resolve({ child, url }); }
        } catch { /* not forwarded yet */ }
        await sleep(150);
      }
      fail('The git-graph server started but is not reachable from here.');
    });
    child.on('error', e => fail(where.side === 'windows'
      ? `Could not start Python on Windows (${e.message}).\n\nInstall Python 3 (python.org or the Microsoft Store), or set GG_PYTHON to the full path of python.exe.`
      : `Could not run ${where.side === 'wsl' ? 'wsl.exe' : 'python3'}: ${e.message}`));
    child.on('exit', code => fail(err.trim() || `The git-graph server exited (code ${code}).`));
  });
}

// ------------------------------------------------------------------ windows and tabs

let nextTabId = 1;
const windows = new Map(); // BrowserWindow.id -> W {win, tabs, active, barReady}
const tabsByWc = new Map(); // webContents.id of a tab's view -> tab
const winOf = w => (w ? windows.get(w.id) : null);
const activeTab = W => W && W.tabs.find(t => t.id === W.active);

function createWindow(repos = [null], activeIndex = 0, { eager = false } = {}) {
  const b = state.bounds || {};
  const win = new BrowserWindow({
    width: b.width || 1440, height: b.height || 900, x: b.x, y: b.y,
    minWidth: 760, minHeight: 480, show: false, title: 'git-graph', backgroundColor: '#1b1d23', icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'tabs-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const W = { win, tabs: [], active: null, barReady: false };
  windows.set(win.id, W);
  win.on('page-title-updated', e => e.preventDefault()); // the title follows the active tab
  win.webContents.on('did-finish-load', () => { W.barReady = true; pushTabs(W); });
  win.webContents.on('before-input-event', (e, input) => tabKeys(W, e, input));
  lockDownContents(win.webContents, () => false);
  win.loadFile(path.join(__dirname, 'tabs.html'));
  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, () => layout(W));
  win.once('ready-to-show', () => { win.show(); layout(W); });
  win.on('close', () => {
    state.maximized = win.isMaximized();
    state.bounds = win.getNormalBounds();
    saveSession(W);
  });
  win.on('closed', () => {
    for (const t of W.tabs) { t.closed = true; stopServer(t.child); }
    windows.delete(win.id);
  });
  if (state.maximized) win.maximize();
  repos.forEach((r, i) => addTab(W, r, { activate: i === activeIndex, lazy: !eager && i !== activeIndex, save: false }));
  if (!W.tabs.length) addTab(W, null);
  return W;
}

/** New tab; `lazy` tabs only start their server when first shown. */
function addTab(W, repo, { activate = true, lazy = false, save = true } = {}) {
  const tab = { id: nextTabId++, W, view: null, repo, child: null, url: null, token: 0, closed: false,
    status: repo ? 'idle' : 'empty', info: {}, errors: [] };
  W.tabs.push(tab);
  if (!lazy) ensureView(tab);
  if (activate) activateTab(W, tab.id); else pushTabs(W);
  if (save) saveSession(W);
  return tab;
}

function ensureView(tab) {
  if (tab.view) return;
  const view = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  view.setBackgroundColor('#1b1d23');
  tab.view = view;
  tabsByWc.set(view.webContents.id, tab);
  lockDownContents(view.webContents, url => tab.url && url.startsWith(tab.url));
  view.webContents.on('before-input-event', (e, input) => tabKeys(tab.W, e, input));
  if (SMOKE) {
    view.webContents.on('console-message', (e, level, message) => {
      const lvl = e && e.level !== undefined ? e.level : level, msg = e && e.message !== undefined ? e.message : message;
      if (lvl === 'error' || lvl === 3) tab.errors.push(msg);
    });
  }
  view.setVisible(false);
  tab.W.win.contentView.addChildView(view);
  layout(tab.W);
  if (tab.repo) openRepoInTab(tab, tab.repo); else showStart(tab);
}

function activateTab(W, id) {
  const tab = W.tabs.find(t => t.id === id);
  if (!tab) return;
  W.active = id;
  ensureView(tab);
  for (const t of W.tabs) if (t.view) t.view.setVisible(t.id === id);
  tab.view.webContents.focus();
  updateTitle(W);
  pushTabs(W);
  saveSession(W);
}

function closeTab(W, id) {
  const i = W.tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [tab] = W.tabs.splice(i, 1);
  tab.closed = true;
  tab.token++;
  stopServer(tab.child);
  if (tab.view) {
    tabsByWc.delete(tab.view.webContents.id);
    W.win.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
  }
  if (!W.tabs.length) return W.win.close(); // last tab closes the window
  if (W.active === id) activateTab(W, W.tabs[Math.min(i, W.tabs.length - 1)].id);
  else { pushTabs(W); saveSession(W); }
}

function moveTab(W, id, to) {
  const i = W.tabs.findIndex(t => t.id === id);
  if (i < 0 || !Number.isInteger(to)) return;
  const [tab] = W.tabs.splice(i, 1);
  W.tabs.splice(Math.max(0, Math.min(to, W.tabs.length)), 0, tab);
  pushTabs(W);
  saveSession(W);
}

function cycleTab(W, step) {
  if (!W || W.tabs.length < 2) return;
  const i = W.tabs.findIndex(t => t.id === W.active);
  activateTab(W, W.tabs[(i + step + W.tabs.length) % W.tabs.length].id);
}

/** Ctrl+1..9 picks a tab (9 = last), Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PgDn / Ctrl+PgUp cycle. */
function tabKeys(W, e, input) {
  if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
  if (input.key === 'Tab') { e.preventDefault(); cycleTab(W, input.shift ? -1 : 1); return; }
  if (input.key === 'PageDown' || input.key === 'PageUp') { e.preventDefault(); cycleTab(W, input.key === 'PageDown' ? 1 : -1); return; }
  if (/^[1-9]$/.test(input.key) && !input.shift && W.tabs.length) {
    e.preventDefault();
    const n = +input.key;
    activateTab(W, (n === 9 ? W.tabs[W.tabs.length - 1] : W.tabs[n - 1] || W.tabs[W.tabs.length - 1]).id);
  }
}

function layout(W) {
  if (W.win.isDestroyed()) return;
  const { width, height } = W.win.getContentBounds();
  for (const t of W.tabs) if (t.view) t.view.setBounds({ x: 0, y: TAB_BAR, width, height: Math.max(0, height - TAB_BAR) });
}

function updateTitle(W) {
  const t = activeTab(W);
  W.win.setTitle(t && t.repo ? `${path.basename(t.repo)} · git-graph` : 'git-graph');
}

/** Send the tab list to the tab bar page. */
function pushTabs(W) {
  if (!W.barReady || W.win.isDestroyed()) return;
  W.win.webContents.send('tabs:state', {
    tabs: W.tabs.map(t => ({
      id: t.id, active: t.id === W.active, status: t.status, repo: t.repo,
      title: t.repo ? path.basename(t.repo) : 'New tab', side: t.repo ? locate(t.repo).side : null,
      branch: t.info.branch || null, op: t.info.op || null,
    })),
  });
}

function showStart(tab, query = {}) {
  tab.view.webContents.loadFile(path.join(__dirname, 'start.html'), { query });
}

async function openRepoInTab(tab, repo) {
  const tok = ++tab.token;
  stopServer(tab.child);
  Object.assign(tab, { child: null, url: null, repo, status: 'loading', info: {} });
  showStart(tab, { loading: repo });
  pushTabs(tab.W);
  if (tab.W.active === tab.id) updateTitle(tab.W);
  saveSession(tab.W);
  try {
    const { child, url } = await startServer(repo);
    if (tok !== tab.token || tab.closed) return stopServer(child);
    Object.assign(tab, { child, url, status: 'ready' });
    child.on('exit', () => { if (tab.child === child && !tab.closed) serverDied(tab); });
    addRecent(repo);
    buildMenu();
    await tab.view.webContents.loadURL(url);
    pushTabs(tab.W);
    if (SMOKE) smokeReport(tab);
  } catch (e) {
    if (tok !== tab.token || tab.closed) return;
    tab.status = 'error';
    showStart(tab, { error: e.message, repo });
    pushTabs(tab.W);
    if (SMOKE) smokeReport(tab, e.message);
  }
}

async function serverDied(tab) {
  tab.child = null;
  tab.status = 'error';
  pushTabs(tab.W);
  const { response } = await dialog.showMessageBox(tab.W.win, {
    type: 'error', title: 'git-graph', message: 'The git-graph server for this tab stopped.',
    detail: tab.repo, buttons: ['Restart', 'Close tab'], defaultId: 0, cancelId: 1,
  });
  if (tab.closed) return;
  if (response === 0) openRepoInTab(tab, tab.repo); else closeTab(tab.W, tab.id);
}

async function pickRepo(W, fromTab) {
  const r = await dialog.showOpenDialog(W ? W.win : undefined, {
    title: 'Open repository', defaultPath: defaultOpenDir(), properties: ['openDirectory'],
  });
  if (!r.canceled && r.filePaths[0]) openPath(W, r.filePaths[0], fromTab);
}

/** Open a repo: switch to its tab if already open, reuse an empty/failed tab, or add a new tab. */
function openPath(W, repo, fromTab) {
  if (!W) return createWindow([repo]);
  const open = W.tabs.find(t => t.repo && t.repo.toLowerCase() === repo.toLowerCase() && t.status !== 'error');
  if (open) return activateTab(W, open.id);
  if (fromTab && (fromTab.status === 'empty' || fromTab.status === 'error')) {
    activateTab(W, fromTab.id);
    return openRepoInTab(fromTab, repo);
  }
  addTab(W, repo);
}

/** Pages stay on our own content; web links open in the default browser. */
function lockDownContents(wc, isOurs) {
  const ours = url => url.startsWith('file:') || isOurs(url);
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !ours(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!ours(url)) e.preventDefault(); });
}

// ------------------------------------------------------------------ menu

function buildMenu() {
  const W = w => winOf(w) || [...windows.values()][0];
  const recent = state.recent.map(p => ({ label: p, click: (_, w) => openPath(W(w), p, activeTab(W(w))) }));
  const onTab = fn => (_, w) => { const t = activeTab(W(w)); if (t) fn(t); };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(IS_MAC ? [{ role: 'appMenu' }] : []),
    {
      label: 'File', submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: (_, w) => W(w) ? addTab(W(w), null) : createWindow() },
        { label: 'Open Repository…', accelerator: 'CmdOrCtrl+O', click: (_, w) => pickRepo(W(w), activeTab(W(w))) },
        {
          label: 'Open Recent', submenu: recent.length
            ? [...recent, { type: 'separator' }, { label: 'Clear Recent', click: () => { state.recent = []; saveState(); buildMenu(); } }]
            : [{ label: 'No recent repositories', enabled: false }],
        },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: (_, w) => { const x = W(w), t = activeTab(x); if (t) closeTab(x, t.id); } },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow() },
        { type: 'separator' },
        { label: IS_WIN ? 'Show in Explorer' : 'Show in File Manager', click: onTab(t => t.repo && shell.openPath(t.repo)) },
        { type: 'separator' },
        IS_MAC ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'View', submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: onTab(t => t.view && t.view.webContents.reload()) },
        {
          // the page reloads from disk, but the server keeps running its old code until restarted
          label: 'Restart Server', accelerator: 'CmdOrCtrl+Shift+R', click: onTab(t => t.repo && openRepoInTab(t, t.repo)),
        },
        { label: 'Restart App', accelerator: 'CmdOrCtrl+Alt+R', click: () => { app.relaunch(); app.quit(); } },
        { label: 'Toggle Developer Tools', accelerator: 'CmdOrCtrl+Shift+I', click: onTab(t => t.view && t.view.webContents.toggleDevTools()) },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window', submenu: [
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: (_, w) => cycleTab(W(w), 1) },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: (_, w) => cycleTab(W(w), -1) },
        { type: 'separator' },
        { role: 'minimize' },
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', click: (_, w) => w && w.close() },
      ],
    },
  ]));
}

// ------------------------------------------------------------------ IPC

const senderTab = e => tabsByWc.get(e.sender.id);
const senderWin = e => winOf(BrowserWindow.fromWebContents(e.sender));

// from a tab's page (start screen or the git-graph UI)
ipcMain.handle('gg:open', e => { const t = senderTab(e); if (t) pickRepo(t.W, t); });
ipcMain.handle('gg:recent', () => state.recent);
ipcMain.handle('gg:openRecent', (e, p) => {
  const t = senderTab(e);
  if (t && typeof p === 'string' && state.recent.includes(p)) openPath(t.W, p, t); // only paths we stored
});
// the page asks for this when it finds the server running older code than itself
ipcMain.handle('gg:restartServer', e => {
  const t = senderTab(e);
  if (!t || !t.repo || Date.now() - (t.restartedAt || 0) < 15000) return false; // no restart loops
  t.restartedAt = Date.now();
  openRepoInTab(t, t.repo);
  return true;
});
// the page reports branch / merge state after each refresh, for the tab bar
ipcMain.on('gg:report', (e, info) => {
  const t = senderTab(e);
  if (!t || !info || typeof info !== 'object') return;
  const str = v => (typeof v === 'string' ? v.slice(0, 200) : null);
  t.info = { branch: str(info.branch), op: str(info.op) };
  pushTabs(t.W);
});

// from the tab bar
ipcMain.on('tabs:activate', (e, id) => { const W = senderWin(e); if (W) activateTab(W, id); });
ipcMain.on('tabs:close', (e, id) => { const W = senderWin(e); if (W) closeTab(W, id); });
ipcMain.on('tabs:new', e => { const W = senderWin(e); if (W) addTab(W, null); });
ipcMain.on('tabs:move', (e, id, to) => { const W = senderWin(e); if (W) moveTab(W, id, to); });

// ------------------------------------------------------------------ smoke test

const smoke = { lines: [], failed: false };
async function smokeReport(tab, error) {
  let line;
  if (error) {
    smoke.failed = true;
    line = `SMOKE FAIL [${tab.repo}] ${error}`;
  } else {
    await sleep(3000); // let the page do its first load
    const p = await tab.view.webContents.executeJavaScript(
      `({ rows: document.querySelectorAll('#rows .row').length, side: document.querySelectorAll('#side .sb-item').length, title: document.title })`);
    if (tab.errors.length) smoke.failed = true;
    line = `SMOKE ${tab.errors.length ? 'FAIL' : 'OK'} [${tab.repo}] side=${locate(tab.repo).side} ${tab.url} rows=${p.rows} sidebar=${p.side} title=${JSON.stringify(p.title)}`
      + tab.errors.map(m => '\nSMOKE ERROR ' + m).join('');
  }
  smoke.lines.push(line);
  if (smoke.lines.length < SMOKE.length) return;
  const W = tab.W;
  const bar = await W.win.webContents.executeJavaScript(`[...document.querySelectorAll('.tab')].map(t => t.textContent).join(' | ')`);
  console.log(smoke.lines.join('\n') + `\nSMOKE TABS ${bar}`);
  app.exit(smoke.failed ? 1 : 0);
}

// ------------------------------------------------------------------ app lifecycle

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const W = [...windows.values()][0];
    if (!W) return createWindow();
    if (W.win.isMinimized()) W.win.restore();
    W.win.focus();
  });
  app.whenReady().then(() => {
    if (IS_WIN) app.setAppUserModelId('io.gitgraph.desktop');
    loadState();
    // pages only ever need the clipboard (copy commit hash)
    session.defaultSession.setPermissionRequestHandler((_, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    buildMenu();
    if (SMOKE) return createWindow(SMOKE, 0, { eager: true });
    if (REPO_ARG) return createWindow([REPO_ARG]);
    const s = state.session;
    if (s && Array.isArray(s.tabs) && s.tabs.length) return createWindow(s.tabs, Math.min(s.active || 0, s.tabs.length - 1));
    createWindow([state.recent[0] || null]);
  });
  app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });
  app.on('activate', () => { if (!windows.size) createWindow(); });
  app.on('before-quit', () => { for (const W of windows.values()) for (const t of W.tabs) stopServer(t.child); });
}
