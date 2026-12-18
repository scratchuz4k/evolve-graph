'use strict';
/*
 * evolve-graph desktop shell.
 *
 * A window shows either Home (an overview of your repositories) or one repository. Each opened
 * repository gets its own view and its own evolve-graph server, started next to its files:
 *   - repo inside WSL (\\wsl.localhost\<distro>\...)  ->  wsl.exe -d <distro> -- python3 server.py
 *   - repo on a Windows drive (D:\...)                ->  python server.py   (Git for Windows)
 *   - macOS / Linux                                   ->  python3 server.py
 * The last few repositories stay loaded so switching back is instant; older ones are closed.
 * Home's status cards come from one-shot `server.py --status` runs, so Home needs no servers.
 * Servers run with --exit-with-stdin: closing a view closes the server's stdin and it exits.
 */
const { app, BrowserWindow, WebContentsView, clipboard, dialog, ipcMain, Menu, safeStorage, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const github = require('./github');
const jira = require('./jira');
const sentry = require('./sentry');
const openPaths = require('./open');
const setupOpen = require('./launch');
const { legacyDecryptor } = require('./legacy-token');
const envcheck = require('./envcheck');
const { canUpdate, createUpdates } = require('./updates');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const DEV = process.argv.includes('--dev');
// GG_SMOKE="repoA;repoB": put them on Home, open each, report what loaded (and page errors), quit.
const SMOKE = process.env.GG_SMOKE ? process.env.GG_SMOKE.split(';').filter(Boolean) : null;
const REPO_ARG = (process.argv.find(a => a.startsWith('--repo=')) || '').slice(7) || null;
const PROJECT = path.resolve(__dirname, '..'); // folder holding server.py and web/
const ICON = path.join(PROJECT, 'web', 'icon-512.png');
const WSL_UNC = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/i;
const WIN_PYTHON = process.env.GG_PYTHON || 'python';
const START_TIMEOUT = 30000;
const KEEP_LOADED = 3; // repositories kept loaded (server + page) for instant switching

// ------------------------------------------------------------------ persisted state

let state = { recent: [], workspace: null, bounds: null, maximized: false, integrations: {}, lastCloneParent: null };
const stateFile = () => path.join(app.getPath('userData'), 'state.json');
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
function loadState() {
  // the app was called git-graph before: its Home list and integrations come along on first run
  const old = path.join(app.getPath('appData'), 'git-graph', 'state.json');
  if (!SMOKE && !fs.existsSync(stateFile()) && fs.existsSync(old)) {
    try { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.copyFileSync(old, stateFile()); } catch { /* start fresh */ }
  }
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; } catch { /* first run */ }
  if (!Array.isArray(state.workspace)) {
    // first run with Home: start from the repos opened before (tabs, then recent)
    const seen = [];
    for (const p of [...((state.session && state.session.tabs) || []), ...state.recent]) {
      if (typeof p === 'string' && !seen.some(x => samePath(x, p))) seen.push(p);
    }
    state.workspace = seen;
  }
  delete state.session;
  if (!state.integrations || typeof state.integrations !== 'object') state.integrations = {};
  if (SMOKE) state.workspace = SMOKE.slice();
  recoverTokens();
}
/** Whether safeStorage can read a saved token (it can't when it was saved with another key). */
function readable(tokenB64) {
  if (!tokenB64 || !safeStorage.isEncryptionAvailable()) return false;
  try { safeStorage.decryptString(Buffer.from(tokenB64, 'base64')); return true; } catch { return false; }
}
/**
 * Tokens copied from git-graph's app data were encrypted with that folder's key: read them with
 * it once and save them encrypted with ours. Ones that still can't be read show as not connected.
 */
function recoverTokens() {
  if (!IS_WIN || !safeStorage.isEncryptionAvailable()) return;
  const saved = ['github', 'jira', 'sentry'].map(k => state.integrations[k]).filter(x => x && x.token && !readable(x.token));
  if (!saved.length) return;
  const decrypt = legacyDecryptor(path.join(app.getPath('appData'), 'git-graph', 'Local State'));
  if (!decrypt) return;
  let fixed = false;
  for (const x of saved) {
    const plain = decrypt(x.token);
    if (plain) { x.token = safeStorage.encryptString(plain).toString('base64'); fixed = true; }
  }
  if (fixed) saveState();
}
function saveState() {
  if (SMOKE) return; // a smoke run must not change the user's lists
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  } catch { /* not fatal */ }
}
function addRecent(p) {
  state.recent = [p, ...state.recent.filter(x => !samePath(x, p))].slice(0, 12);
  saveState();
}
function addToWorkspace(p) {
  if (!state.workspace.some(x => samePath(x, p))) { state.workspace.push(p); saveState(); }
}
const inWorkspace = p => typeof p === 'string' && state.workspace.some(x => samePath(x, p));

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
      throw new Error(`The repository is in WSL distro "${where.distro}" but evolve-graph is installed in "${m[1]}". `
        + 'Install evolve-graph on a Windows drive to use it with every distro.');
    }
    return m[2].replace(/\\/g, '/');
  }
  const d = /^([a-z]):\\(.*)$/i.exec(p);
  if (d) return `/mnt/${d[1].toLowerCase()}/${d[2].replace(/\\/g, '/')}`;
  throw new Error(`WSL can't reach ${p}.`);
}
/** Start server.py on the right side. */
function spawnPy(where, args) {
  const opts = { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } };
  return where.side === 'wsl'
    ? spawn('wsl.exe', ['-d', where.distro, '--', 'python3', '-u', serverScript(where), ...args], opts)
    : spawn(IS_WIN ? WIN_PYTHON : 'python3', ['-u', serverScript(where), ...args], opts);
}
const spawnError = (where, e) => (where.side === 'windows'
  ? `Could not start Python on Windows (${e.message}).\n\nInstall Python 3 (python.org or the Microsoft Store), or set GG_PYTHON to the full path of python.exe.`
  : `Could not run ${where.side === 'wsl' ? 'wsl.exe' : 'python3'}: ${e.message}`);
function defaultOpenDir() {
  const last = state.recent[0] || state.workspace[state.workspace.length - 1];
  if (last) return path.dirname(last);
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
    let where, child;
    try {
      where = locate(repo);
      child = spawnPy(where, [where.path, '--no-open', '--port', '0', '--exit-with-stdin', ...(DEV ? ['--dev'] : [])]);
    } catch (e) { return reject(e); }
    let out = '', err = '', settled = false;
    const fail = msg => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopServer(child);
      reject(new Error(msg));
    };
    const timer = setTimeout(() => fail('The evolve-graph server did not start in time.\n' + err), START_TIMEOUT);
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
      fail('The evolve-graph server started but is not reachable from here.');
    });
    child.on('error', e => fail(spawnError(where, e)));
    child.on('exit', code => fail(err.trim() || `The evolve-graph server exited (code ${code}).`));
  });
}

/**
 * Home status for `paths`: one `server.py --status` process per side (WSL distro / Windows),
 * or one per repo with fetch. Resolves [{path, ok, branch, ahead, behind, dirty, ...}].
 */
function runStatus(paths, fetch = false) {
  const groups = new Map();
  for (const p of paths) {
    const where = locate(p), key = where.side + ':' + (where.distro || '').toLowerCase();
    if (!groups.has(key)) groups.set(key, { where, items: [] });
    groups.get(key).items.push({ orig: p, arg: where.path });
  }
  const one = ({ where, items }) => new Promise(resolve => {
    const failAll = error => resolve(items.map(i => ({ path: i.orig, ok: false, error })));
    let child;
    try { child = spawnPy(where, ['--status', ...(fetch ? ['--fetch'] : []), ...items.map(i => i.arg)]); }
    catch (e) { return failAll(e.message); }
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); failAll('Timed out reading the repository status.'); }, fetch ? 330000 : 60000);
    child.stdout.on('data', d => { out += decode(d); });
    child.stderr.on('data', d => { err += decode(d); });
    child.on('error', e => { clearTimeout(timer); failAll(spawnError(where, e)); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out.trim().split('\n').pop());
        resolve(items.map((i, k) => ({ ...(res[k] || { ok: false, error: 'No status' }), path: i.orig })));
      } catch { failAll((err.trim().split('\n').pop() || 'Could not read the repository status.').slice(0, 300)); }
    });
  });
  return Promise.all([...groups.values()].map(one)).then(r => r.flat());
}

// ------------------------------------------------------------------ windows, Home and repo views

let nextViewId = 1;
const windows = new Map(); // BrowserWindow.id -> W {win, repos: [R], current: R.id | null}
const reposByWc = new Map(); // webContents.id of a repo view -> R
const winOf = w => (w ? windows.get(w.id) : null);
const currentRepo = W => W && W.repos.find(r => r.id === W.current);

function createWindow({ repo = null } = {}) {
  const b = state.bounds || {};
  const win = new BrowserWindow({
    width: b.width || 1440, height: b.height || 900, x: b.x, y: b.y,
    minWidth: 760, minHeight: 480, show: false, title: 'evolve-graph', backgroundColor: '#1b1d23', icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const W = { win, repos: [], current: null, homeErrors: [] };
  windows.set(win.id, W);
  win.on('page-title-updated', e => e.preventDefault()); // the title follows what is shown
  lockDownContents(win.webContents, () => false);
  if (SMOKE) watchErrors(win.webContents, W.homeErrors);
  win.loadFile(path.join(__dirname, 'home.html'));
  for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, () => layout(W));
  win.once('ready-to-show', () => { win.show(); layout(W); });
  win.on('close', () => {
    state.maximized = win.isMaximized();
    state.bounds = win.getNormalBounds();
    saveState();
  });
  win.on('closed', () => {
    for (const r of W.repos) { r.closed = true; stopServer(r.child); }
    windows.delete(win.id);
  });
  if (state.maximized) win.maximize();
  if (repo) showRepo(W, repo);
  return W;
}

function showHome(W) {
  W.current = null;
  for (const r of W.repos) r.view.setVisible(false);
  W.win.webContents.focus();
  W.win.setTitle('evolve-graph');
  if (!W.win.webContents.isLoading()) W.win.webContents.send('home:refresh');
}

/** Show a repository: its loaded view if there is one, otherwise load it. */
function showRepo(W, repo) {
  addToWorkspace(repo);
  let R = W.repos.find(r => samePath(r.repo, repo));
  if (!R) {
    const view = new WebContentsView({
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    view.setBackgroundColor('#1b1d23');
    R = { id: nextViewId++, W, view, repo, child: null, url: null, token: 0, closed: false, status: 'loading', errors: [], lastUsed: 0 };
    W.repos.push(R);
    reposByWc.set(view.webContents.id, R);
    lockDownContents(view.webContents, url => R.url && url.startsWith(R.url));
    if (SMOKE) watchErrors(view.webContents, R.errors);
    view.setVisible(false);
    W.win.contentView.addChildView(view);
    layout(W);
    openRepoInView(R, repo);
  }
  W.current = R.id;
  R.lastUsed = Date.now();
  for (const r of W.repos) r.view.setVisible(r === R);
  R.view.webContents.focus();
  W.win.setTitle(`${path.basename(repo)} · evolve-graph`);
  unloadOld(W);
  return R;
}

/** Keep only the most recently used repositories loaded. */
function unloadOld(W) {
  const byUse = [...W.repos].sort((a, b) => b.lastUsed - a.lastUsed);
  for (const R of byUse.slice(KEEP_LOADED)) if (R.id !== W.current) closeRepoView(W, R);
}
function closeRepoView(W, R) {
  W.repos = W.repos.filter(r => r !== R);
  R.closed = true;
  R.token++;
  stopServer(R.child);
  reposByWc.delete(R.view.webContents.id);
  W.win.contentView.removeChildView(R.view);
  R.view.webContents.close();
  if (W.current === R.id) showHome(W);
}

function layout(W) {
  if (W.win.isDestroyed()) return;
  const { width, height } = W.win.getContentBounds();
  // Home's bottom bar (and its setup panel when open) stays visible under the repository views
  const h = Math.max(0, height - (W.inset || 0));
  for (const r of W.repos) r.view.setBounds({ x: 0, y: 0, width, height: h });
}

function showStart(R, query = {}) {
  R.view.webContents.loadFile(path.join(__dirname, 'start.html'), { query });
}

async function openRepoInView(R, repo) {
  const tok = ++R.token;
  stopServer(R.child);
  Object.assign(R, { child: null, url: null, repo, status: 'loading' });
  showStart(R, { loading: repo });
  let resolveReady;
  R.ready = new Promise(r => { resolveReady = r; });
  try {
    const { child, url } = await startServer(repo);
    if (tok !== R.token || R.closed) return stopServer(child);
    Object.assign(R, { child, url, status: 'ready' });
    child.on('exit', () => { if (R.child === child && !R.closed) serverDied(R); });
    addRecent(repo);
    buildMenu();
    await R.view.webContents.loadURL(url);
    resolveReady({ ok: true });
  } catch (e) {
    if (tok !== R.token || R.closed) return;
    R.status = 'error';
    showStart(R, { error: e.message, repo });
    resolveReady({ ok: false, error: e.message });
  }
}

async function serverDied(R) {
  R.child = null;
  const { response } = await dialog.showMessageBox(R.W.win, {
    type: 'error', title: 'evolve-graph', message: 'The evolve-graph server for this repository stopped.',
    detail: R.repo, buttons: ['Restart', 'Back to Home'], defaultId: 0, cancelId: 1,
  });
  if (R.closed) return;
  if (response === 0) openRepoInView(R, R.repo); else closeRepoView(R.W, R);
}

async function pickFolder(W) {
  const r = await dialog.showOpenDialog(W ? W.win : undefined, {
    title: 'Open repository', defaultPath: defaultOpenDir(), properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0] || null;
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
function watchErrors(wc, list) {
  wc.on('console-message', e => { if (e.level === 'error') list.push(e.message); });
}

// ------------------------------------------------------------------ menu

function buildMenu() {
  const W = w => winOf(w) || [...windows.values()][0];
  const onRepo = fn => (_, w) => { const R = currentRepo(W(w)); if (R) fn(R); };
  const recent = state.recent.map(p => ({ label: p, click: (_, w) => (W(w) ? showRepo(W(w), p) : createWindow({ repo: p })) }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(IS_MAC ? [{ role: 'appMenu' }] : []),
    {
      label: 'File', submenu: [
        { label: 'Home', accelerator: 'CmdOrCtrl+H', click: (_, w) => W(w) && showHome(W(w)) },
        {
          label: 'Open Repository…', accelerator: 'CmdOrCtrl+O',
          click: async (_, w) => { const x = W(w), p = await pickFolder(x); if (p) (x ? showRepo(x, p) : createWindow({ repo: p })); },
        },
        {
          label: 'Open Recent', submenu: recent.length
            ? [...recent, { type: 'separator' }, { label: 'Clear Recent', click: () => { state.recent = []; saveState(); buildMenu(); } }]
            : [{ label: 'No recent repositories', enabled: false }],
        },
        { type: 'separator' },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow() },
        { label: IS_WIN ? 'Show in Explorer' : 'Show in File Manager', click: onRepo(R => shell.openPath(R.repo)) },
        { type: 'separator' },
        IS_MAC ? { role: 'close' } : { role: 'quit' },
      ],
    },
    opener.menu(), // Open in VS Code / terminal, editor and terminal settings (launch.js)
    {
      label: 'View', submenu: [
        {
          label: 'Reload', accelerator: 'CmdOrCtrl+R',
          click: (_, w) => { const x = W(w), R = currentRepo(x); (R ? R.view.webContents : x && x.win.webContents)?.reload(); },
        },
        {
          // the page reloads from disk, but the server keeps running its old code until restarted
          label: 'Restart Server', accelerator: 'CmdOrCtrl+Shift+R', click: onRepo(R => openRepoInView(R, R.repo)),
        },
        { label: 'Restart App', accelerator: 'CmdOrCtrl+Alt+R', click: () => { app.relaunch(); app.quit(); } },
        {
          label: 'Toggle Developer Tools', accelerator: 'CmdOrCtrl+Shift+I',
          click: (_, w) => { const x = W(w), R = currentRepo(x); (R ? R.view.webContents : x && x.win.webContents)?.toggleDevTools(); },
        },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', click: (_, w) => w && w.close() }] },
    {
      label: 'Help', submenu: [
        { label: 'Check for Updates…', enabled: !!updates, click: () => updates.check(true) }, // the answer shows in the bottom bar
        { label: `Version ${app.getVersion()}${updates ? '' : ' (not installed: no updates)'}`, enabled: false },
      ],
    },
  ]));
}

// ------------------------------------------------------------------ IPC

const senderWin = e => winOf(BrowserWindow.fromWebContents(e.sender));
const senderRepo = e => reposByWc.get(e.sender.id);
/** Home-only calls must come from the window's own page (home.html), not a repo view. */
const homeOf = e => { const W = senderWin(e); return W && e.sender === W.win.webContents ? W : null; };
// Open in VS Code / terminal / Explorer (IPC open:*, the Open menu)
const opener = setupOpen({
  ipcMain, shell, dialog, locate, senderRepo, homeOf, inWorkspace,
  getState: () => state, saveState, buildMenu: () => buildMenu(),
  currentRepo: w => currentRepo(winOf(w) || [...windows.values()][0]),
});

// from any page
ipcMain.handle('gg:home', e => { const W = senderWin(e); if (W) showHome(W); });
ipcMain.handle('gg:open', async e => {
  const W = senderWin(e), p = await pickFolder(W);
  if (W && p) showRepo(W, p);
});
ipcMain.handle('gg:recent', () => state.workspace);
ipcMain.handle('gg:openRecent', (e, p) => {
  const W = senderWin(e);
  if (W && (inWorkspace(p) || state.recent.includes(p))) showRepo(W, p); // only paths we stored
});
// the repo page asks for this when it finds its server running older code than itself
ipcMain.handle('gg:restartServer', e => {
  const R = senderRepo(e);
  if (!R || Date.now() - (R.restartedAt || 0) < 15000) return false; // no restart loops
  R.restartedAt = Date.now();
  openRepoInView(R, R.repo);
  return true;
});
ipcMain.on('gg:report', () => { /* branch/merge state: Home reads status itself */ });

// ------------------------------------------------------------------ setup checks (Home's bottom bar)

let envCache = null; // {needKey, at, promise}: re-probed when Home's sides change, on Re-check, or after 10 minutes
function envChecks(fresh) {
  const need = envcheck.needs(state.workspace.map(locate));
  const needKey = JSON.stringify(need);
  if (!fresh && envCache && envCache.needKey === needKey && Date.now() - envCache.at < 600000) return envCache.promise;
  const promise = envcheck.probe({ python: IS_WIN ? WIN_PYTHON : 'python3', distros: need.distros }).then(p => {
    const checks = envcheck.buildChecks(p, need);
    return { checks, ...envcheck.summarize(checks), version: app.getVersion() };
  });
  envCache = { needKey, at: Date.now(), promise };
  promise.catch(() => { if (envCache && envCache.promise === promise) envCache = null; });
  return promise;
}
ipcMain.handle('env:check', async (e, fresh) => (homeOf(e) ? { ...(await envChecks(!!fresh)), seen: state.envSeen || '' } : null));
// the problems the user has already seen: the panel opens by itself only when they change
ipcMain.handle('env:seen', (e, key) => { if (homeOf(e) && typeof key === 'string') { state.envSeen = key.slice(0, 2000); saveState(); } });
ipcMain.handle('env:inset', (e, px) => {
  const W = homeOf(e);
  if (W) { W.inset = Math.max(0, Math.min(4000, Math.round(+px || 0))); layout(W); }
});

// ------------------------------------------------------------------ updates (the bottom bar)

let updates = null; // null when this copy can't be updated (run from source, win-unpacked)
function startUpdates() {
  if (SMOKE || !canUpdate({ packaged: app.isPackaged, platform: process.platform, exe: process.execPath, name: app.getName(), exists: fs.existsSync })) return;
  updates = createUpdates({
    updater: require('electron-updater').autoUpdater,
    send: s => { for (const W of windows.values()) if (!W.win.isDestroyed()) W.win.webContents.send('upd:changed', s); },
  });
  updates.start();
}
ipcMain.handle('upd:state', e => (homeOf(e) && updates ? updates.state() : null));
ipcMain.handle('upd:restart', e => { if (homeOf(e) && updates) updates.restart(); });

// from Home
const entry = p => ({ path: p, title: path.basename(p) || p, side: locate(p).side });
ipcMain.handle('home:list', e => (homeOf(e) ? state.workspace.map(entry) : []));
ipcMain.handle('home:status', async e => {
  if (!homeOf(e)) return [];
  const list = await runStatus(state.workspace.slice());
  for (const s of list) if (s && s.ok) remoteUrls.set(s.path.toLowerCase(), { at: Date.now(), url: s.remote || '' }); // Sentry's project guesses
  return list;
});
ipcMain.handle('home:open', (e, p) => { const W = homeOf(e); if (W && inWorkspace(p)) showRepo(W, p); });
ipcMain.handle('home:openWindow', (e, p) => { if (homeOf(e) && inWorkspace(p)) createWindow({ repo: p }); });
ipcMain.handle('home:add', async e => {
  const W = homeOf(e);
  const p = W && await pickFolder(W);
  if (!p) return null;
  addToWorkspace(p);
  return entry(p);
});
ipcMain.handle('home:remove', (e, p) => {
  const W = homeOf(e);
  if (!W || !inWorkspace(p)) return;
  state.workspace = state.workspace.filter(x => !samePath(x, p));
  saveState();
  for (const X of windows.values()) {
    const R = X.repos.find(r => samePath(r.repo, p));
    if (R) closeRepoView(X, R);
  }
});
ipcMain.handle('home:reveal', (e, p) => { if (homeOf(e) && inWorkspace(p)) shell.openPath(p); });
ipcMain.handle('home:move', (e, p, to) => {
  if (!homeOf(e) || !inWorkspace(p) || !Number.isInteger(to)) return;
  const list = state.workspace.filter(x => !samePath(x, p));
  list.splice(Math.max(0, Math.min(to, list.length)), 0, state.workspace.find(x => samePath(x, p)));
  state.workspace = list;
  saveState();
});

// ------------------------------------------------------------------ integrations (GitHub now, Jira later)

/*
 * GitHub connection, one of three methods (state.integrations.github.method):
 *   'device' - "Sign in with GitHub" (device flow, your own OAuth App's client ID)
 *   'git'    - git's own login, read from Git Credential Manager when needed (nothing stored)
 *   'token'  - a pasted personal access token
 * Stored tokens are encrypted by the OS (DPAPI on Windows) and only ever used here, in main.
 */
let gitTokenCache = null;
const clientId = () => process.env.GG_GITHUB_CLIENT_ID || state.integrations.githubClientId || null;

async function githubToken() {
  const g = state.integrations.github;
  if (!g) return null;
  if (g.method === 'git') {
    if (!gitTokenCache) gitTokenCache = await github.gitCredentialToken();
    return gitTokenCache;
  }
  if (!g.token || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(Buffer.from(g.token, 'base64')); } catch { return null; }
}
function integrationsStatus() {
  const g = state.integrations.github;
  return {
    encryption: safeStorage.isEncryptionAvailable(),
    // a saved token that can't be decrypted any more counts as not connected (lost: sign in again)
    github: g && (g.method === 'git' || readable(g.token))
      ? { connected: true, login: g.login, name: g.name, method: g.method || 'token' }
      : { connected: false, lost: !!(g && g.token) },
    clientId: clientId(),
    deviceRunning: !!device,
    jira: state.integrations.jira && readable(state.integrations.jira.token)
      ? { connected: true, site: state.integrations.jira.site, email: state.integrations.jira.email, name: state.integrations.jira.name }
      : state.integrations.jira && state.integrations.jira.token
        ? { connected: false, lost: true, site: state.integrations.jira.site, email: state.integrations.jira.email }
        : { connected: false },
    jiraPrefs: jiraPrefs(),
    sentry: sentryStatus(),
  };
}
/** Check a token with GitHub and save the connection (encrypted unless it's git's own login). */
async function saveGithub(method, token) {
  const me = await github.whoami(token);
  if (method === 'git') {
    state.integrations.github = { method, login: me.login, name: me.name };
    gitTokenCache = token;
  } else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows can't encrypt the token here, so it won't be saved.");
    state.integrations.github = { method, token: safeStorage.encryptString(token).toString('base64'), login: me.login, name: me.name };
  }
  repoCache = null;
  saveState();
  return integrationsStatus();
}
let repoCache = null; // {at, list}
let device = null;    // the device-flow sign-in in progress: {signal}

ipcMain.handle('int:status', e => (homeOf(e) ? integrationsStatus() : null));
ipcMain.handle('int:github:connect', async (e, token) => { // personal access token
  if (!homeOf(e)) return null;
  token = typeof token === 'string' ? token.trim() : '';
  if (!/^[\w-]{20,255}$/.test(token)) return { ok: false, error: "That doesn't look like a GitHub token." };
  try { return { ok: true, status: await saveGithub('token', token) }; } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('int:github:useGit', async e => { // git's login from Git Credential Manager
  if (!homeOf(e)) return null;
  try { return { ok: true, status: await saveGithub('git', await github.gitCredentialToken()) }; } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('int:github:setClientId', (e, id) => {
  if (!homeOf(e)) return null;
  id = typeof id === 'string' ? id.trim() : '';
  if (!/^[\w.]{16,40}$/.test(id)) return { ok: false, error: "That doesn't look like an OAuth App Client ID." };
  state.integrations.githubClientId = id;
  saveState();
  return { ok: true, status: integrationsStatus() };
});
// "Sign in with GitHub": get a code, copy it, open github.com/login/device, poll in the background
ipcMain.handle('int:github:deviceStart', async e => {
  const W = homeOf(e);
  if (!W) return null;
  const id = clientId();
  if (!id) return { ok: false, needClientId: true };
  if (device) device.signal.cancelled = true;
  let start;
  try { start = await github.deviceStart(id); } catch (err) { return { ok: false, error: err.message }; }
  const me = device = { signal: {} };
  clipboard.writeText(start.userCode);
  shell.openExternal(start.verificationUri);
  github.devicePoll(id, start, { signal: me.signal })
    .then(token => saveGithub('device', token))
    .then(status => ({ ok: true, status }), err => ({ ok: false, error: err.message }))
    .then(res => {
      if (device === me) device = null;
      if (!me.signal.cancelled && !W.win.isDestroyed()) W.win.webContents.send('int:github:deviceDone', res);
    });
  return { ok: true, userCode: start.userCode, verificationUri: start.verificationUri, expiresIn: start.expiresIn };
});
ipcMain.handle('int:github:deviceCancel', e => {
  if (homeOf(e) && device) { device.signal.cancelled = true; device = null; }
});
ipcMain.handle('int:github:disconnect', e => {
  if (!homeOf(e)) return null;
  delete state.integrations.github;
  gitTokenCache = null;
  repoCache = null;
  saveState();
  return integrationsStatus();
});
ipcMain.handle('int:github:repos', async (e, fresh) => {
  if (!homeOf(e)) return null;
  if (!fresh && repoCache && Date.now() - repoCache.at < 120000) return { ok: true, repos: repoCache.list };
  try {
    const token = await githubToken();
    if (!token) return { ok: false, error: 'GitHub is not connected.' };
    const list = await github.listRepos(token);
    repoCache = { at: Date.now(), list };
    return { ok: true, repos: list };
  } catch (err) {
    gitTokenCache = null; // git's login may have been renewed: read it again next time
    return { ok: false, error: err.message };
  }
});

// ------------------------------------------------------------------ CI status (repository views)

/*
 * A repository view asks for its commits' GitHub checks: only when GitHub is connected and the
 * repository's remote (origin, else the first) is on GitHub; otherwise nothing is asked.
 */
const ciResults = github.ciCache();
const ciRepos = new Map(); // repository path (lower case) -> {at, p: Promise<{owner, name} | null>}
function ciRepoFor(repo) {
  const k = repo.toLowerCase(), c = ciRepos.get(k);
  if (c && Date.now() - c.at < 600000) return c.p;
  const p = runStatus([repo]).then(([s]) => (s && s.ok ? github.ciRemoteRepo(s.remote) : null), () => null);
  ciRepos.set(k, { at: Date.now(), p });
  return p;
}
ipcMain.handle('ci:status', async (e, shas, hot) => {
  const R = senderRepo(e);
  if (!R || !Array.isArray(shas)) return null;
  shas = [...new Set(shas.filter(h => typeof h === 'string' && /^[0-9a-f]{40}$/.test(h)))].slice(0, 150);
  hot = Array.isArray(hot) ? hot.filter(h => shas.includes(h)).slice(0, 10) : []; // just-pushed tips: re-asked sooner
  let token = null;
  try { token = await githubToken(); } catch { /* git's login is gone: same as not connected */ }
  if (!token) return { ok: false, off: 'github' };
  const repo = await ciRepoFor(R.repo);
  if (!repo) return { ok: false, off: 'remote' };
  try {
    return { ok: true, repo: `${repo.owner}/${repo.name}`, results: await ciResults.get(token, repo, shas, hot) };
  } catch (err) {
    gitTokenCache = null; // git's login may have been renewed: read it again next time
    return { ok: false, error: err.message };
  }
});

// ------------------------------------------------------------------ Jira (Cloud: email + API token)

/*
 * state.integrations.jira = {site, email, token (encrypted by the OS), accountId, name}
 * state.jiraPrefs = {template, max, base, fetch, repoByProject: {CPQ: path}}: "Start work" settings
 */
function jiraPrefs() {
  const p = state.jiraPrefs || {};
  return {
    template: typeof p.template === 'string' && p.template.trim() ? p.template : jira.DEFAULT_TEMPLATE,
    max: Number.isInteger(p.max) && p.max >= 0 ? p.max : jira.DEFAULT_MAX,
    base: typeof p.base === 'string' && p.base.trim() ? p.base : 'dev',
    fetch: p.fetch !== false,
    repoByProject: p.repoByProject && typeof p.repoByProject === 'object' ? p.repoByProject : {},
    board: Number.isInteger(p.board) ? p.board : null, // the Jira view's board
    afterPush: typeof p.afterPush === 'string' ? p.afterPush : '', // transition / status name, '' = off
  };
}
function jiraCreds() {
  const j = state.integrations.jira;
  if (!j || !j.token || !safeStorage.isEncryptionAvailable()) return null;
  try { return { site: j.site, email: j.email, token: safeStorage.decryptString(Buffer.from(j.token, 'base64')) }; } catch { return null; }
}
let issueCache = null; // {at, list}

ipcMain.handle('int:jira:connect', async (e, { site, email, token } = {}) => {
  if (!homeOf(e)) return null;
  try {
    site = jira.normalizeSite(site);
    email = typeof email === 'string' ? email.trim() : '';
    token = typeof token === 'string' ? token.trim() : '';
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Enter the email of your Atlassian account.');
    if (!/^\S{16,400}$/.test(token)) throw new Error("That doesn't look like an Atlassian API token.");
    const me = await jira.whoami({ site, email, token });
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows can't encrypt the token here, so it won't be saved.");
    state.integrations.jira = { site, email, token: safeStorage.encryptString(token).toString('base64'), accountId: me.accountId, name: me.name };
    issueCache = null; boardCache = null; backlogCache.clear();
    saveState();
    return { ok: true, status: integrationsStatus() };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('int:jira:disconnect', e => {
  if (!homeOf(e)) return null;
  delete state.integrations.jira;
  issueCache = null; boardCache = null; backlogCache.clear();
  saveState();
  return integrationsStatus();
});
ipcMain.handle('int:jira:prefs', (e, p = {}) => {
  if (!homeOf(e)) return null;
  const cur = jiraPrefs();
  if (typeof p.template === 'string') {
    if (!/\{key\}/.test(p.template)) return { ok: false, error: 'The branch name template needs {key}.' };
    cur.template = p.template.trim().slice(0, 200);
  }
  if (p.max !== undefined) cur.max = Math.max(0, Math.min(250, parseInt(p.max, 10) || 0));
  if (typeof p.base === 'string' && p.base.trim()) cur.base = p.base.trim().slice(0, 200);
  if (typeof p.fetch === 'boolean') cur.fetch = p.fetch;
  if (typeof p.afterPush === 'string') cur.afterPush = p.afterPush.trim().slice(0, 100);
  state.jiraPrefs = cur;
  saveState();
  return { ok: true, status: integrationsStatus() };
});
ipcMain.handle('jira:issues', async (e, fresh) => {
  if (!homeOf(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  if (!fresh && issueCache && Date.now() - issueCache.at < 60000) return { ok: true, issues: issueCache.list, site: creds.site };
  try {
    const list = await jira.myIssues(creds);
    issueCache = { at: Date.now(), list };
    return { ok: true, issues: list, site: creds.site };
  } catch (err) { return { ok: false, error: err.message }; }
});
// The Jira view: boards, and one board's sprints + backlog (cached a minute; ↻ reloads)
let boardCache = null; // {at, list}
const backlogCache = new Map(); // board id -> {at, data}
ipcMain.handle('jira:boards', async (e, fresh) => {
  if (!homeOf(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  try {
    if (fresh || !boardCache || Date.now() - boardCache.at > 300000) boardCache = { at: Date.now(), list: await jira.boards(creds) };
    return { ok: true, boards: boardCache.list, board: jiraPrefs().board, site: creds.site, me: state.integrations.jira.accountId || null };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('jira:backlog', async (e, boardId, fresh) => {
  if (!homeOf(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  const id = Number(boardId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'Choose a board.' };
  const p = jiraPrefs();
  if (p.board !== id) { p.board = id; state.jiraPrefs = p; saveState(); } // remembered for next time
  const c = backlogCache.get(id);
  if (!fresh && c && Date.now() - c.at < 60000) return { ok: true, ...c.data };
  try {
    const data = await jira.boardBacklog(creds, id);
    backlogCache.set(id, { at: Date.now(), data });
    return { ok: true, ...data };
  } catch (err) { return { ok: false, error: err.message }; }
});
/** One ticket's details for the ticket drawer. */
ipcMain.handle('jira:issue', async (e, key) => {
  if (!homeOf(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  try { return { ok: true, issue: await jira.issueDetail(creds, String(key)) }; } catch (err) { return { ok: false, error: err.message }; }
});
/** Branch name for an issue (template preview in Integrations, suggestion in Start work). */
ipcMain.handle('jira:branchName', (e, issue, template, max) => {
  if (!homeOf(e) || !issue || typeof issue.key !== 'string') return null;
  const p = jiraPrefs();
  return jira.branchName(issue, typeof template === 'string' ? template : p.template, max !== undefined ? max : p.max);
});
/** What "Start work" suggests for an issue: repository (last used for its project), base, name. */
ipcMain.handle('jira:startDefaults', (e, issue) => {
  if (!homeOf(e) || !issue || typeof issue.key !== 'string') return null;
  const p = jiraPrefs(), last = p.repoByProject[issue.project];
  return {
    repos: state.workspace.map(entry),
    repo: last && inWorkspace(last) ? last : null,
    base: p.base, fetch: p.fetch,
    branch: jira.branchName(issue, p.template, p.max),
  };
});
/** Run `server.py ARGS...` once on the repository's side and resolve its last JSON line. */
function runOnce(repo, args, timeout, what) {
  return new Promise(resolve => {
    const where = locate(repo);
    let child;
    try { child = spawnPy(where, [args[0], where.path, ...args.slice(1)]); }
    catch (err) { return resolve({ ok: false, error: err.message }); }
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, error: `Timed out ${what}.` }); }, timeout);
    child.stdout.on('data', d => { out += decode(d); });
    child.stderr.on('data', d => { err += decode(d); });
    child.on('error', er => { clearTimeout(timer); resolve({ ok: false, error: spawnError(where, er) }); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, error: err.trim().split('\n').pop() || `Failed ${what}.` }); }
    });
  });
}
/** A Home repository's branches (local and remote), for Start work. */
ipcMain.handle('jira:branches', (e, repo) => {
  if (!homeOf(e)) return null;
  if (!inWorkspace(repo)) return { ok: false, error: 'Not a Home repository.' };
  return runOnce(repo, ['--branches'], 60000, 'reading the branches');
});
/** Create the issue's branch from the newest base in a Home repository (or check out an existing one), then open it. */
ipcMain.handle('jira:start', async (e, { repo, project, branch, base, fetch } = {}) => {
  const W = homeOf(e);
  if (!W) return null;
  if (!inWorkspace(repo)) return { ok: false, error: 'Choose a repository from Home.' };
  branch = typeof branch === 'string' ? branch.trim() : '';
  base = typeof base === 'string' ? base.trim() : '';
  if (!branch || branch.startsWith('-')) return { ok: false, error: 'Enter a branch name.' };
  if (!base || base.startsWith('-')) return { ok: false, error: 'Choose the branch to start from.' };
  const res = await runOnce(repo, ['--start-branch', branch, base, ...(fetch ? ['--fetch'] : [])], 330000, 'creating the branch');
  if (res.ok) {
    const p = jiraPrefs();
    if (typeof project === 'string' && /^[A-Z][A-Z0-9_]*$/.test(project)) p.repoByProject[project] = state.workspace.find(x => samePath(x, repo));
    if (!res.existed) { p.base = base; p.fetch = !!fetch; } // remember how new branches start
    state.jiraPrefs = p;
    saveState();
    showRepo(W, repo); // an already-open view notices the switch by itself (it polls the repo)
  }
  return res;
});

// ------------------------------------------------------------------ GitHub pull requests

/*
 * Repo views: a PR badge on each branch of a GitHub remote, and Create pull request. Home: your
 * open pull requests and the ones waiting for your review. Everything cached about a minute.
 */
const remoteCache = new Map(); // repo path (lowercase) -> {at, remotes: {name: "owner/name"}, fallback}
const pullCache = new Map();   // "owner/name" (lowercase) -> {at, list}
const infoCache = new Map();   // "owner/name" (lowercase) -> {at, info}
let myPullsCache = null;       // {at, data}

/** A repository's GitHub remotes and its default remote (evolve-graph --remotes on its side). */
async function repoGithubRemotes(repo, fresh) {
  const k = repo.toLowerCase(), c = remoteCache.get(k);
  if (!fresh && c && Date.now() - c.at < 60000) return c;
  const r = await runOnce(repo, ['--remotes'], 60000, 'reading the remotes');
  if (!r.ok) throw new Error(r.error || 'Could not read the remotes.');
  const v = { at: Date.now(), remotes: github.githubRemotes(r.remotes), fallback: r.default || 'origin' };
  remoteCache.set(k, v);
  return v;
}
async function repoInfoCached(token, slug) {
  const k = slug.toLowerCase(), c = infoCache.get(k);
  if (c && Date.now() - c.at < 3600000) return c.info;
  const info = await github.repoInfo(token, slug);
  infoCache.set(k, { at: Date.now(), info });
  return info;
}
/**
 * Pull requests of a repository's GitHub remotes and, for a fork, of its parent (where its
 * pull requests usually go). One unreachable repository doesn't hide the others' pull requests.
 */
async function remotePulls(token, remotes, fresh) {
  const slugs = new Map();
  for (const s of Object.values(remotes)) slugs.set(s.toLowerCase(), s);
  await Promise.all([...slugs.values()].map(async s => {
    try { const i = await repoInfoCached(token, s); if (i.parent) slugs.set(i.parent.slug.toLowerCase(), i.parent.slug); } catch { /* listed below */ }
  }));
  const errors = [];
  const lists = await Promise.all([...slugs.entries()].map(async ([k, slug]) => {
    const c = pullCache.get(k);
    if (!fresh && c && Date.now() - c.at < 60000) return c.list;
    try {
      const list = await github.repoPulls(token, slug);
      pullCache.set(k, { at: Date.now(), list });
      return list;
    } catch (err) {
      if (err.status === 401) throw err;
      errors.push(`${slug}: ${err.message}`);
      return [];
    }
  }));
  return { list: lists.flat(), error: errors.join('\n') || null };
}
/** Sidebar refs from a repo page, reduced to what the matching reads. */
const str = v => (typeof v === 'string' ? v : '');
function cleanRef(r) {
  if (!r || (r.type !== 'branch' && r.type !== 'remote')) return null;
  return { type: r.type, name: str(r.name), short: str(r.short), remote: str(r.remote), upstream: str(r.upstream) || null, gone: !!r.gone, target: str(r.target) || null };
}
async function prToken() {
  try { return await githubToken(); } catch { return null; }
}

/** {ok, github, prs: {"branch:feat" | "remote:origin/feat": pull request}} for a repo view's refs. */
ipcMain.handle('pr:list', async (e, refs, fresh) => {
  const R = senderRepo(e);
  if (!R) return null;
  const token = await prToken();
  if (!token) return { ok: false, notConnected: true };
  try {
    const { remotes, fallback } = await repoGithubRemotes(R.repo, fresh);
    if (!Object.keys(remotes).length) return { ok: true, github: false, prs: {} };
    const { list, error } = await remotePulls(token, remotes, fresh);
    const clean = (Array.isArray(refs) ? refs.slice(0, 5000) : []).map(cleanRef).filter(Boolean);
    return { ok: true, github: true, prs: github.branchPulls(clean, remotes, list, fallback), error };
  } catch (err) {
    gitTokenCache = null; // git's login may have been renewed: read it again next time
    return { ok: false, error: err.message };
  }
});
/**
 * What Create pull request suggests for a branch: where it is on GitHub, the repositories it can
 * go into (a fork's parent first) with their branches, and a title and body (from the Jira
 * issue the branch name carries, when Jira is connected).
 */
ipcMain.handle('pr:defaults', async (e, ref) => {
  const R = senderRepo(e);
  if (!R) return null;
  const token = await prToken();
  if (!token) return { ok: false, notConnected: true };
  try {
    const { remotes, fallback } = await repoGithubRemotes(R.repo);
    const head = github.refHead(cleanRef(ref), remotes, fallback);
    if (!head) return { ok: false, error: 'This branch is not on GitHub. Push it first.' };
    const info = await repoInfoCached(token, head.slug);
    const targets = await Promise.all([info.parent, { slug: info.slug, defaultBranch: info.defaultBranch }].filter(Boolean)
      .map(async t => {
        const [branches, templates] = await Promise.all([github.repoBranches(token, t.slug), templatesCached(token, t.slug, t.defaultBranch)]);
        return { ...t, branches, templates };
      }));
    let issue = null;
    const creds = jiraCreds();
    if (creds) {
      for (const key of github.issueKeysIn(head.branch)) {
        try { issue = jira.mapIssue(creds, await jira.call(creds, `/rest/api/3/issue/${key}?fields=summary,issuetype,project`)); break; } catch { /* not an issue */ }
      }
    }
    return { ok: true, head, targets, ...github.pullText(head.branch, issue), issue: issue && { key: issue.key, url: issue.url } };
  } catch (err) { return { ok: false, error: err.message }; }
});
/** The base repository's pull request templates (cached 10 minutes; none when GitHub can't say). */
const templateCache = new Map(); // "owner/name@branch" (lowercase) -> {at, list}
async function templatesCached(token, slug, ref) {
  const k = `${slug}@${ref}`.toLowerCase(), c = templateCache.get(k);
  if (c && Date.now() - c.at < 600000) return c.list;
  let list = [];
  try { list = await github.prTemplates(token, slug, ref); } catch { return []; } // not cached: try again next time
  templateCache.set(k, { at: Date.now(), list });
  return list;
}
/** The commits and changed files (with diffs) a pull request from `ref` into `slug`:`base` would hold. */
const compareCache = new Map(); // "slug|base|head slug:branch" -> {at, data}
ipcMain.handle('pr:compare', async (e, opts = {}) => {
  const R = senderRepo(e);
  if (!R || !opts || typeof opts !== 'object') return null;
  const token = await prToken();
  if (!token) return { ok: false, notConnected: true };
  try {
    const { remotes, fallback } = await repoGithubRemotes(R.repo);
    const head = github.refHead(cleanRef(opts.ref), remotes, fallback);
    if (!head) return { ok: false, error: 'This branch is not on GitHub. Push it first.' };
    const slug = str(opts.slug), base = str(opts.base);
    const k = `${slug}|${base}|${head.slug}:${head.branch}`.toLowerCase(), c = compareCache.get(k);
    if (!opts.fresh && c && Date.now() - c.at < 30000) return { ok: true, ...c.data };
    const data = await github.compare(token, { slug, base, head });
    compareCache.set(k, { at: Date.now(), data });
    if (compareCache.size > 20) compareCache.delete(compareCache.keys().next().value);
    return { ok: true, ...data };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('pr:create', async (e, opts = {}) => {
  const R = senderRepo(e);
  if (!R || !opts || typeof opts !== 'object') return null;
  const token = await prToken();
  if (!token) return { ok: false, notConnected: true };
  try {
    const { remotes, fallback } = await repoGithubRemotes(R.repo);
    const head = github.refHead(cleanRef(opts.ref), remotes, fallback);
    if (!head) return { ok: false, error: 'This branch is not on GitHub. Push it first.' };
    const slug = str(opts.slug);
    const pr = await github.createPull(token, { slug, head, base: str(opts.base), title: str(opts.title), body: str(opts.body), draft: !!opts.draft });
    pullCache.delete(slug.toLowerCase());
    myPullsCache = null;
    return { ok: true, pr };
  } catch (err) { return { ok: false, error: err.message }; }
});
/** Home's GitHub view: {mine, review}. */
ipcMain.handle('int:github:pulls', async (e, fresh) => {
  if (!homeOf(e)) return null;
  if (!fresh && myPullsCache && Date.now() - myPullsCache.at < 60000) return { ok: true, ...myPullsCache.data };
  const token = await prToken();
  if (!token) return { ok: false, notConnected: true };
  try {
    const data = await github.myPulls(token);
    myPullsCache = { at: Date.now(), data };
    return { ok: true, ...data };
  } catch (err) {
    gitTokenCache = null;
    return { ok: false, error: err.message };
  }
});
// ------------------------------------------------------------------ Jira in repository views

/*
 * A repository view shows the checked-out branch's issue (card + full ticket), a status dot on
 * each local branch with an issue key, and moves issues (Move to…, and after a push when
 * jiraPrefs.afterPush is set). Only repository views call these. Answers are cached a minute.
 */
const repoIssueCache = new Map(); // site + key -> {at, issue | null}: statuses and summaries
const repoDetailCache = new Map(); // site + key -> {at, issue}: the full ticket
function repoJiraChanged(creds, key) {
  repoIssueCache.delete(creds.site + ' ' + key);
  repoDetailCache.delete(creds.site + ' ' + key);
  issueCache = null; backlogCache.clear(); // Home's lists show the status too
}
const repoJira = (e, fn) => {
  if (!senderRepo(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  return fn(creds).catch(err => ({ ok: false, error: err.message }));
};
/** Move to… is in both ticket drawers: Home's and a repository view's. */
const anyJira = (e, fn) => {
  if (!senderRepo(e) && !homeOf(e)) return null;
  const creds = jiraCreds();
  if (!creds) return { ok: false, notConnected: true };
  return fn(creds).catch(err => ({ ok: false, error: err.message }));
};
const validKey = k => typeof k === 'string' && /^[A-Z][A-Z0-9_]*-\d+$/.test(k);

ipcMain.handle('jira:repo:info', e => {
  if (!senderRepo(e)) return null;
  const creds = jiraCreds();
  return { connected: !!creds, site: creds ? creds.site : '', afterPush: jiraPrefs().afterPush };
});
/** Branch names → {keys: {branch: KEY}, issues: {KEY: issue}}: one JQL search for the keys not cached. */
ipcMain.handle('jira:repo:statuses', (e, branches, fresh) => repoJira(e, async creds => {
  const keys = {};
  for (const b of (Array.isArray(branches) ? branches : []).slice(0, 1000)) {
    const k = typeof b === 'string' && jira.keyFromBranch(b);
    if (k) keys[b] = k;
  }
  const all = [...new Set(Object.values(keys))], now = Date.now(), id = k => creds.site + ' ' + k;
  const stale = all.filter(k => fresh || !repoIssueCache.has(id(k)) || now - repoIssueCache.get(id(k)).at > 60000);
  if (stale.length) {
    const got = await jira.issueStatuses(creds, stale);
    for (const k of stale) repoIssueCache.set(id(k), { at: now, issue: got[k] || null });
  }
  const issues = {};
  for (const k of all) { const c = repoIssueCache.get(id(k)); if (c && c.issue) issues[k] = c.issue; }
  return { ok: true, keys, issues, site: creds.site };
}));
/** The full ticket (same as Home's ticket drawer). */
ipcMain.handle('jira:repo:issue', (e, key, fresh) => repoJira(e, async creds => {
  if (!validKey(key)) return { ok: false, error: 'Not an issue key.' };
  const id = creds.site + ' ' + key, c = repoDetailCache.get(id);
  if (!fresh && c && Date.now() - c.at < 60000) return { ok: true, issue: c.issue };
  const issue = await jira.issueDetail(creds, key);
  repoDetailCache.set(id, { at: Date.now(), issue });
  repoIssueCache.set(id, { at: Date.now(), issue });
  return { ok: true, issue };
}));
ipcMain.handle('jira:repo:transitions', (e, key) => anyJira(e, async creds => {
  if (!validKey(key)) return { ok: false, error: 'Not an issue key.' };
  return { ok: true, transitions: await jira.transitions(creds, key) };
}));
ipcMain.handle('jira:repo:transition', (e, key, transitionId) => anyJira(e, async creds => {
  if (!validKey(key)) return { ok: false, error: 'Not an issue key.' };
  await jira.transition(creds, key, String(transitionId));
  repoJiraChanged(creds, key);
  return { ok: true };
}));
/** After a successful push of `branch`: move its issue as set in Integrations (off when empty). */
ipcMain.handle('jira:repo:afterPush', (e, branch) => repoJira(e, async creds => {
  const to = jiraPrefs().afterPush, key = typeof branch === 'string' && jira.keyFromBranch(branch);
  if (!to || !key) return { ok: true, skipped: true };
  const r = await jira.moveIssueTo(creds, key, to);
  if (r.moved) repoJiraChanged(creds, key);
  return { ok: true, key, ...r };
}));

// ------------------------------------------------------------------ Sentry (sentry.io or self-hosted: personal token)

/*
 * state.integrations.sentry = {host, token (encrypted by the OS), name, email, orgs: [{slug, name, region}], org}
 * state.sentryPrefs = {repoByProject: {"<project id>": "<Home repo path>" | "off"}}: the repository
 *   each Sentry project's code lives in. Several projects can share one (a backend and a frontend).
 *   Nothing saved for a project: the Home repository named like it (cpq-api, cpq-web → cpq).
 * Home shows every unresolved issue of the organization; a repository view, its projects'.
 */
function sentryOrg() {
  const s = state.integrations.sentry;
  return (s && Array.isArray(s.orgs) && s.orgs.find(o => o.slug === s.org)) || null;
}
function sentryCreds() {
  const s = state.integrations.sentry, o = sentryOrg();
  if (!s || !s.token || !o || !safeStorage.isEncryptionAvailable()) return null;
  try { return { host: s.host, region: o.region, org: o.slug, token: safeStorage.decryptString(Buffer.from(s.token, 'base64')) }; } catch { return null; }
}
function sentryPrefs() {
  const p = state.sentryPrefs || {};
  return { repoByProject: p.repoByProject && typeof p.repoByProject === 'object' ? p.repoByProject : {} };
}
function sentryStatus() {
  const s = state.integrations.sentry;
  if (!s) return { connected: false };
  const info = { host: s.host, name: s.name, email: s.email, org: s.org, orgs: (s.orgs || []).map(o => ({ slug: o.slug, name: o.name })) };
  return readable(s.token) ? { connected: true, ...info } : { connected: false, lost: !!s.token, ...info };
}
// projects are cached 5 minutes; issue lists and issues a minute (↻ reloads)
let sentryProjectCache = null;              // {at, org, list}
const sentryListCache = new Map();          // org + project ids ("*" = all) -> {at, list}
const sentryDetailCache = new Map();        // org + issue id -> {at, issue}
const remoteUrls = new Map();               // repo path (lower case) -> {at, url}: its remote, from Home's status or asked
function sentryForget() { sentryProjectCache = null; sentryListCache.clear(); sentryDetailCache.clear(); }

async function sentryProjects(creds, fresh) {
  const c = sentryProjectCache;
  if (!fresh && c && c.org === creds.org && Date.now() - c.at < 300000) return c.list;
  const list = await sentry.projects(creds);
  sentryProjectCache = { at: Date.now(), org: creds.org, list };
  return list;
}
const remoteName = url => (/([^/:\\]+?)(?:\.git)?\/*$/.exec(String(url || '')) || [])[1] || '';
/** Home's repositories with the names a project may be named after: its folder and its remote (when known). */
function sentryHomeRepos() {
  return state.workspace.map(p => {
    const c = remoteUrls.get(p.toLowerCase());
    return { path: p, title: path.basename(p), names: [path.basename(p), remoteName(c && c.url)] };
  });
}
/**
 * Every project and the repository its code is in: [{project, repo (path | null), how}].
 * how = 'set' (chosen in Integrations), 'guess' (named like the repository), 'off', 'none'.
 */
async function sentryProjectRepos(creds, fresh) {
  const list = await sentryProjects(creds, fresh), map = sentryPrefs().repoByProject, repos = sentryHomeRepos();
  return list.map(project => {
    const m = map[project.id];
    if (m === 'off') return { project, repo: null, how: 'off' };
    if (typeof m === 'string' && inWorkspace(m)) return { project, repo: state.workspace.find(x => samePath(x, m)), how: 'set' };
    const r = sentry.guessRepo(project, repos);
    return r ? { project, repo: r.path, how: 'guess' } : { project, repo: null, how: 'none' };
  });
}
/** The repository view's projects. Asks git for its remote once (10 minutes) when Home hasn't. */
async function sentryProjectsOf(creds, repo) {
  const k = repo.toLowerCase(), c = remoteUrls.get(k);
  if (!c || Date.now() - c.at > 600000) {
    const [s] = await runStatus([repo]).catch(() => []);
    remoteUrls.set(k, { at: Date.now(), url: s && s.ok ? s.remote || '' : '' });
  }
  return (await sentryProjectRepos(creds)).filter(x => x.repo && samePath(x.repo, repo));
}
/** Each frame's file in the repository (frame.rel), when it is there: what "open in editor" opens. */
function sentryLocateFrames(repo, issue) {
  if (!issue.event) return issue;
  let where;
  try { where = locate(repo); } catch { return issue; }
  const found = new Map();
  const has = rel => { try { return fs.existsSync(openPaths.target(where, repo, rel).win); } catch { return false; } };
  const exceptions = issue.event.exceptions.map(ex => ({
    ...ex,
    frames: ex.frames.map(f => {
      if (!f.file) return f;
      if (!found.has(f.file)) { if (found.size >= 40) return f; found.set(f.file, sentry.pathCandidates(f.file, f.abs).find(has) || null); }
      return { ...f, rel: found.get(f.file) };
    }),
  }));
  return { ...issue, event: { ...issue.event, exceptions } };
}
async function sentryIssues(creds, projectIds, fresh) {
  const k = creds.org + ' ' + (projectIds ? projectIds.slice().sort().join(',') : '*'), c = sentryListCache.get(k);
  if (!fresh && c && Date.now() - c.at < 60000) return c.list;
  const list = await sentry.issues(creds, projectIds ? { projectIds } : {});
  sentryListCache.set(k, { at: Date.now(), list });
  return list;
}
/** Home and repository views: fn(creds, repoView | null). */
const anySentry = (e, fn) => {
  const R = senderRepo(e);
  if (!R && !homeOf(e)) return null;
  const creds = sentryCreds();
  if (!creds) return Promise.resolve({ ok: false, notConnected: true });
  return fn(creds, R || null).catch(err => ({ ok: false, error: err.message }));
};
const SENTRY_ID = /^\d{1,20}$/;

ipcMain.handle('int:sentry:connect', async (e, { host, token } = {}) => {
  if (!homeOf(e)) return null;
  try {
    host = sentry.normalizeHost(host);
    token = typeof token === 'string' ? token.trim() : '';
    if (!/^[\w.=+/-]{20,500}$/.test(token)) throw new Error("That doesn't look like a Sentry token.");
    const me = await sentry.whoami(host, token);
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows can't encrypt the token here, so it won't be saved.");
    const old = state.integrations.sentry;
    const org = old && old.host === host && me.orgs.some(o => o.slug === old.org) ? old.org : me.orgs[0].slug;
    if (!old || old.host !== host || old.org !== org) state.sentryPrefs = { repoByProject: {} }; // projects belong to an organization
    state.integrations.sentry = { host, token: safeStorage.encryptString(token).toString('base64'), name: me.name, email: me.email, orgs: me.orgs, org };
    sentryForget();
    saveState();
    return { ok: true, status: integrationsStatus() };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('int:sentry:disconnect', e => {
  if (!homeOf(e)) return null;
  delete state.integrations.sentry;
  sentryForget();
  saveState();
  return integrationsStatus();
});
ipcMain.handle('int:sentry:org', (e, slug) => {
  if (!homeOf(e)) return null;
  const s = state.integrations.sentry;
  if (!s || !(s.orgs || []).some(o => o.slug === slug)) return { ok: false, error: 'Unknown organization.' };
  if (s.org !== slug) { s.org = slug; state.sentryPrefs = { repoByProject: {} }; sentryForget(); saveState(); }
  return { ok: true, status: integrationsStatus() };
});
/** Integrations → Sentry: every project and its repository, and Home's repositories to pick from. */
ipcMain.handle('int:sentry:projects', (e, fresh) => (homeOf(e) ? anySentry(e, async creds => ({
  ok: true,
  projects: (await sentryProjectRepos(creds, fresh)).map(x => ({ ...x.project, repo: x.repo, how: x.how })),
  repos: state.workspace.map(p => ({ path: p, title: path.basename(p) })),
})) : null));
/** choice: 'auto' (the repository named like it), 'off', or a Home repository's path. */
ipcMain.handle('int:sentry:map', (e, projectId, choice) => {
  if (!homeOf(e)) return null;
  if (!SENTRY_ID.test(String(projectId))) return { ok: false, error: 'Not a Sentry project.' };
  const p = sentryPrefs(), k = String(projectId);
  if (choice === 'auto') delete p.repoByProject[k];
  else if (choice === 'off') p.repoByProject[k] = 'off';
  else if (inWorkspace(choice)) p.repoByProject[k] = state.workspace.find(x => samePath(x, choice));
  else return { ok: false, error: 'Not a Home repository.' };
  state.sentryPrefs = p;
  saveState();
  return { ok: true };
});
/** Home's Sentry view: the organization's unresolved issues, and the repository of each project. */
ipcMain.handle('sentry:issues', (e, fresh) => (homeOf(e) ? anySentry(e, async creds => {
  const [list, pr] = await Promise.all([sentryIssues(creds, null, fresh), sentryProjectRepos(creds)]);
  const repos = {};
  for (const x of pr) if (x.repo) repos[x.project.id] = { path: x.repo, title: path.basename(x.repo) };
  return { ok: true, issues: list, org: creds.org, host: creds.host, repos };
}) : null));
/** A repository view: the unresolved issues of its projects (one or several: backend, frontend…). */
ipcMain.handle('sentry:repo:issues', (e, fresh) => (senderRepo(e) ? anySentry(e, async (creds, R) => {
  const projects = (await sentryProjectsOf(creds, R.repo)).map(x => x.project);
  if (!projects.length) return { ok: true, projects: [], issues: [] };
  const list = await sentryIssues(creds, projects.map(p => p.id), fresh);
  return { ok: true, projects, issues: list, org: creds.org };
}) : null));
/** The issue drawer: issue + latest event, with frames found in its project's repository. */
ipcMain.handle('sentry:issue', (e, id, fresh) => anySentry(e, async (creds, R) => {
  id = String(id);
  if (!SENTRY_ID.test(id)) return { ok: false, error: 'Not a Sentry issue.' };
  const k = creds.org + ' ' + id, c = sentryDetailCache.get(k);
  let issue = !fresh && c && Date.now() - c.at < 60000 ? c.issue : null;
  if (!issue) { issue = await sentry.issueDetail(creds, id); sentryDetailCache.set(k, { at: Date.now(), issue }); }
  let repo = R ? R.repo : null;
  if (!repo) {
    const m = (await sentryProjectRepos(creds)).find(x => x.project.id === issue.project.id);
    repo = m ? m.repo : null;
  }
  return { ok: true, issue: repo ? sentryLocateFrames(repo, issue) : issue, repo: R ? null : repo, repoTitle: repo ? path.basename(repo) : '' };
}));
/** action: resolve | resolveNext | ignore | unresolve */
ipcMain.handle('sentry:setStatus', (e, id, action) => anySentry(e, async creds => {
  id = String(id);
  if (!SENTRY_ID.test(id)) return { ok: false, error: 'Not a Sentry issue.' };
  const r = await sentry.setStatus(creds, id, String(action));
  sentryListCache.clear();
  sentryDetailCache.delete(creds.org + ' ' + id);
  return { ok: true, ...r };
}));

// ------------------------------------------------------------------ clone

ipcMain.handle('clone:defaults', e => (homeOf(e) ? { parent: state.lastCloneParent || defaultOpenDir() } : null));
ipcMain.handle('clone:pickParent', async (e, start) => {
  const W = homeOf(e);
  if (!W) return null;
  const r = await dialog.showOpenDialog(W.win, {
    title: 'Clone into folder', defaultPath: typeof start === 'string' ? start : defaultOpenDir(), properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0] || null;
});
/** Clone `url` into parent/name with the git on the parent folder's side; progress goes to Home. */
ipcMain.handle('clone:run', async (e, opts = {}) => {
  // the token goes through stdin, never the command line; only for GitHub https URLs
  const url = typeof opts.url === 'string' ? opts.url.trim() : '';
  let token = null;
  if (url.startsWith('https://github.com/')) { try { token = await githubToken(); } catch { /* clone without it */ } }
  return cloneRun(e, opts, token);
});
function cloneRun(e, { url, parent, name } = {}, token) {
  return new Promise(resolve => {
  const W = homeOf(e);
  if (!W) return resolve(null);
  if (typeof url !== 'string' || !url.trim() || url.trim().startsWith('-')) return resolve({ ok: false, error: 'Enter a repository URL.' });
  if (typeof name !== 'string' || !/^[\w.-]+$/.test(name) || /^\.+$/.test(name)) return resolve({ ok: false, error: 'Folder name: letters, numbers, ".", "-" and "_" only.' });
  if (typeof parent !== 'string' || !parent) return resolve({ ok: false, error: 'Choose a folder to clone into.' });
  url = url.trim();
  const dest = path.join(parent, name), where = locate(dest);
  let child;
  try { child = spawnPy(where, ['--clone', url, where.path]); } catch (err) { return resolve({ ok: false, error: err.message }); }
  child.stdin.end((token || '') + '\n');
  let buf = '', result = null, err = '';
  child.stdout.on('data', d => {
    buf += decode(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.progress && !W.win.isDestroyed()) W.win.webContents.send('clone:progress', ev.progress);
      if (ev.done || ev.error) result = ev;
    }
  });
  child.stderr.on('data', d => { err += decode(d); });
  child.on('error', er => resolve({ ok: false, error: spawnError(where, er) }));
  child.on('close', () => {
    if (!result) return resolve({ ok: false, error: err.trim().split('\n').pop() || 'git clone stopped unexpectedly.' });
    if (result.error) return resolve({ ok: false, error: result.error });
    state.lastCloneParent = parent;
    addToWorkspace(dest);
    resolve({ ok: true, path: dest });
  });
  });
}

// ------------------------------------------------------------------ smoke test

/** Screenshot for GG_SMOKE_SHOT; a failure (e.g. the screen is locked) is reported, not fatal. */
async function saveShot(wc, name, lines) {
  try { fs.writeFileSync(path.join(process.env.GG_SMOKE_SHOT, name), (await wc.capturePage()).toPNG()); }
  catch (err) { lines.push(`SMOKE SHOT ${name} skipped: ${err.message}`); }
}
async function smokeRun(W) {
  const lines = [];
  let failed = false;
  while (W.win.webContents.isLoading()) await sleep(100);
  await sleep(500);
  for (let i = 0; i < 100; i++) { // wait until Home has drawn every card's status
    const pending = await W.win.webContents.executeJavaScript(`document.querySelectorAll('.card.loading').length`);
    const cards = await W.win.webContents.executeJavaScript(`document.querySelectorAll('.card').length`);
    if (cards && !pending) break;
    await sleep(200);
  }
  const cards = await W.win.webContents.executeJavaScript(
    `[...document.querySelectorAll('.card')].map(c => c.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160))`);
  lines.push(`SMOKE HOME ${cards.length} cards`, ...cards.map(c => '  ' + c));
  // the bottom bar's setup checks: wait for them, report, screenshot with the panel open
  let envBar = '';
  for (let i = 0; i < 150 && (!envBar || envBar === 'Checking setup…'); i++) {
    envBar = await W.win.webContents.executeJavaScript(`document.getElementById('envTxt').innerText`);
    if (envBar === 'Checking setup…') await sleep(200);
  }
  const envPanel = await W.win.webContents.executeJavaScript(`({ open: !document.getElementById('envPanel').hidden, rows: document.querySelectorAll('#envList .erow').length,
    bad: document.querySelectorAll('#envList .erow.e-bad').length })`);
  lines.push(`SMOKE ENV bar="${envBar.replace(/s+/g, ' ')}" panel=${envPanel.open ? 'open' : 'closed'} rows=${envPanel.rows} bad=${envPanel.bad} inset=${W.inset || 0}`);
  if (process.env.GG_SMOKE_SHOT) {
    if (!envPanel.open) await W.win.webContents.executeJavaScript(`document.getElementById('envBtn').click()`);
    await sleep(300);
    await saveShot(W.win.webContents, 'home-env.png', lines);
    if (!envPanel.open) await W.win.webContents.executeJavaScript(`document.getElementById('envBtn').click()`);
  }  // the Integrations and Clone dialogs open and close without errors
  const dlg = await W.win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    document.getElementById('intSide').click(); await wait(500);
    const ints = document.querySelectorAll('#dlg .itab').length;
    // the drawer's resize edge: drag to 600px, then reset
    const grip = document.querySelector('#dlg .dgrip'), box = document.querySelector('#dlg .dbox');
    applyDrawerWidth(600); const resized = box.offsetWidth === 600; applyDrawerWidth(0);
    const gripOk = !!grip && resized;
    document.querySelector('#dlg [data-close]').click();
    document.getElementById('cloneBtn').click(); await wait(500);
    const modes = document.querySelectorAll('#dlg .seg button').length, form = !!document.getElementById('clName');
    document.querySelector('#dlg [data-close]').click(); await wait(400); // the drawer slides out
    return { ints, modes, form, gripOk, closed: document.getElementById('dlg').hidden };
  })()`);
  if (!dlg.gripOk || !dlg.closed) failed = true;
  lines.push(`SMOKE DIALOGS integrations=${dlg.ints} cloneModes=${dlg.modes} cloneForm=${dlg.form} resizable=${dlg.gripOk} closed=${dlg.closed}`);
  // Jira: settings card + branch preview; My issues and Start work with made-up issues (no network)
  const wc = W.win.webContents, shot = async name => {
    if (!process.env.GG_SMOKE_SHOT) return;
    await sleep(300);
    await saveShot(wc, name, lines);
  };
  const jr = await wc.executeJavaScript(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), q = id => document.getElementById(id);
    q('intSide').click(); await wait(500);
    document.querySelector('.itab[data-tab="jira"]').click(); await wait(500);
    const card = !!q('jiTpl'); q('jiPrefs').open = true; await wait(300);
    const preview = q('jiPrev').textContent;
    closeDialog();
    const now = Date.now();
    ISS.connected = true;
    ISS.list = [
      { key: 'CPQ-101', summary: 'Show queue position on Cloud Market jobs', status: 'In Progress', statusCat: 'indeterminate', priority: 'High', type: 'Story', project: 'CPQ', updated: now - 3600e3, url: 'https://example.atlassian.net/browse/CPQ-101', parent: null },
      { key: 'CPQ-571', summary: 'Display Cost Price and Sell Price on Quote Items', status: 'Code Review', statusCat: 'indeterminate', priority: 'Medium', type: 'Task', project: 'CPQ', updated: now - 86400e3, url: 'https://example.atlassian.net/browse/CPQ-571', parent: { key: 'CPQ-500', summary: 'Pricing' } },
      { key: 'CPQ-612', summary: 'Quote PDF shows wrong currency symbol for CHF', status: 'To Do', statusCat: 'new', priority: 'Highest', type: 'Bug', project: 'CPQ', updated: now - 3 * 86400e3, url: 'https://example.atlassian.net/browse/CPQ-612', parent: null },
    ];
    window.__view = VIEW; // put back afterwards (the view is remembered)
    setView('repos'); // My issues sits under the repositories
    renderIssues();
    return { card, preview, shown: document.querySelectorAll('#ilist .issue').length, groups: document.querySelectorAll('#ilist .igroup').length };
  })()`);
  await shot('home-issues.png');
  // GitHub view with made-up repositories: one matches a Home repo's origin
  const gh = await wc.executeJavaScript(`(() => {
    const remote = [...status.values()].map(s => ghSlug(s.remote)).find(Boolean) || 'acme/nothing';
    Object.assign(GH, { connected: true, login: 'someone', error: '', list: [
      { fullName: remote, name: remote.split('/')[1], private: true, fork: false, archived: false, description: 'Already on Home', pushedAt: new Date(Date.now() - 3600e3).toISOString(), cloneUrl: 'https://github.com/' + remote + '.git' },
      { fullName: 'acme/web-app', name: 'web-app', private: true, fork: false, archived: false, description: 'Customer portal', pushedAt: new Date(Date.now() - 86400e3).toISOString(), cloneUrl: 'https://github.com/acme/web-app.git' },
      { fullName: 'acme/old-thing', name: 'old-thing', private: false, fork: true, archived: true, description: '', pushedAt: new Date(Date.now() - 400 * 86400e3).toISOString(), cloneUrl: 'https://github.com/acme/old-thing.git' },
    ] });
    setView('github');
    renderGithub();
    return { rows: document.querySelectorAll('#glist .grow').length, open: document.querySelectorAll('#glist [data-open]').length, clone: document.querySelectorAll('#glist [data-clone]').length };
  })()`);
  await shot('home-github.png');
  // Jira view: a made-up board with an active sprint, a future one and the backlog
  const bd = await wc.executeJavaScript(`(() => {
    const now = Date.now(), I = (key, summary, status, cat, type, prio, who) => ({ key, summary, status, statusCat: cat, type, priority: prio, project: 'CPQ', updated: now,
      url: 'https://example.atlassian.net/browse/' + key, parent: null, assignee: who ? { name: who, id: who === 'Marcos Ferreira' ? 'me' : 'x' } : null });
    loadedFor.add(1);
    BD.shut = new Set(['s3']);
    Object.assign(BD, { connected: true, me: 'me', site: 'https://example.atlassian.net', boards: [{ id: 1, name: 'KAN board', type: 'scrum', project: 'CPQ', projectName: 'CPQ 2.0' }, { id: 2, name: 'OPS board', type: 'kanban', project: 'OPS', projectName: 'Operations' }], board: 1, error: '', loading: false, data: {
      sprints: [
        { id: 2, name: 'CPQ Sprint 12', state: 'active', goal: 'Prices on quote items', start: now - 7 * 86400e3, end: now + 7 * 86400e3, issues: [
          I('CPQ-571', 'Display Cost Price and Sell Price on Quote Items', 'Code Review', 'indeterminate', 'Story', 'Medium', 'Marcos Ferreira'),
          I('CPQ-101', 'Show queue position on Cloud Market jobs', 'In Progress', 'indeterminate', 'Story', 'High', 'Steve Oliveira'),
          I('CPQ-588', 'Rounding of sell price with discounts', 'Done', 'done', 'Bug', 'High', 'Marcos Ferreira'),
          I('CPQ-590', 'Quote summary totals per charge type', 'To Do', 'new', 'Task', 'Low', null)] },
        { id: 3, name: 'CPQ Sprint 13', state: 'future', goal: '', start: 0, end: 0, issues: [I('CPQ-600', 'Export quotes to CSV', 'To Do', 'new', 'Story', 'Medium', null)] },
      ],
      backlog: [I('CPQ-612', 'Quote PDF shows wrong currency symbol for CHF', 'To Do', 'new', 'Bug', 'Highest', null), I('CPQ-615', 'Bulk edit quote items', 'To Do', 'new', 'Story', 'Low', 'Ana Silva')],
    } });
    setView('jira');
    renderBoard();
    document.querySelector('#blist th[data-sort="priority"]').click(); // sort by priority: Highest first
    const firstByPrio = document.querySelector('#blist .sprint:last-child tbody tr').dataset.key;
    document.querySelector('#blist th[data-sort="priority"]').click(); document.querySelector('#blist th[data-sort="priority"]').click(); // back to Jira's order
    if (firstByPrio !== 'CPQ-612' || document.querySelectorAll('#blist th.on').length) return { sorted: false };
    // type icons also for Portuguese type names
    const icons = typeIcon({ type: 'História' }).includes('#63ba3c') && typeIcon({ type: 'Tarefa' }).includes('#4bade8')
      && typeIcon({ type: 'Problema' }).includes('#e5493a') && typeIcon({ type: 'Subtarefa' }).includes('rect x="5"')
      && typeIcon({ type: 'Épico' }).includes('#904ee2') && !typeIcon({ type: '' }).includes('<svg');
    if (!icons) return { sorted: true, icons: false };
    return { sorted: true, sections: document.querySelectorAll('#blist .sprint').length, rows: document.querySelectorAll('#blist .issue').length, boards: document.querySelectorAll('#bselect option').length };
  })()`);
  await shot('home-backlog.png');
  lines.push(`SMOKE JIRA BOARD sections=${bd.sections} rows=${bd.rows} boards=${bd.boards} sortable=${bd.sorted}`);
  if (!bd.sorted || bd.sections !== 3 || bd.rows !== 7 || bd.boards !== 2) failed = true;
  await wc.executeJavaScript(`setView('repos'); true`);
  // Start work on CPQ-571: the first Home repo's branches are read (real), the issue's ones listed
  const sw = await wc.executeJavaScript(`(async () => {
    document.querySelector('#ilist .issue[data-key="CPQ-571"]').click();
    for (let i = 0; i < 100 && !(SW && SW.branches); i++) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 200));
    // made-up ticket details (Jira isn't asked), with hostile HTML that must come out harmless
    const now = Date.now();
    SW.sprint = 'CPQ Sprint 12';
    SW.detail = { ...SW.issue, reporter: { name: 'Steve Oliveira' }, assignee: { name: 'Marcos Ferreira' }, labels: ['pricing', 'quotes'], components: ['Quotes'], fixVersions: ['1.7.6'],
      created: now - 9 * 86400e3, updated: now - 3600e3, commentTotal: 3,
      descriptionHtml: '<p>Show <b>cost price</b> and <b>sell price</b> on each quote item.</p><ul><li>Sidebar shows both</li><li>Charge rows use sell price</li></ul><img src="x" onerror="window.__xss=1"><script>window.__xss=2</script><a href="javascript:window.__xss=3">bad</a> <a href="/browse/CPQ-500">CPQ-500</a>',
      subtasks: [{ key: 'CPQ-572', summary: 'API: add sell_price', status: 'Done', statusCat: 'done', type: 'Sub-task' }, { key: 'CPQ-573', summary: 'Sidebar UI', status: 'In Progress', statusCat: 'indeterminate', type: 'Sub-task' }],
      links: [{ label: 'is blocked by', key: 'CPQ-500', summary: 'Pricing model', status: 'Done', statusCat: 'done' }],
      comments: [{ author: 'Steve Oliveira', created: now - 7200e3, html: '<p>Looks good on staging, moving to <b>UAT</b>.</p>' }, { author: 'Marcos Ferreira', created: now - 86400e3, html: '<p>PR is up.</p>' }] };
    renderDetail();
    await new Promise(r => setTimeout(r, 500)); // a handler that tried to run would show up as a page error
    const rich = document.querySelector('#tdBody .rich').innerHTML;
    const safe = !/<script|<img|onerror|javascript:/i.test(rich) && rich.includes('href="https://example.atlassian.net/browse/CPQ-500"') && !window.__xss;
    const meta = document.querySelectorAll('#tdMeta .tmi, #tdHead > span, #tdHead > button').length, buttons = document.querySelectorAll('.jt .igo, .jt .c-go').length;
    return { branch: document.getElementById('swName') && document.getElementById('swName').value, repos: document.querySelectorAll('#swRepo option').length,
      existing: document.querySelectorAll('#swExisting .xrow').length, bases: document.querySelectorAll('#swBases option').length, error: SW && SW.branches && SW.branches.error,
      formHidden: document.getElementById('swNewRow').hidden && document.getElementById('swGo').hidden, newButton: !document.getElementById('swNew').hidden,
      safe, meta, buttons, rich: safe ? '' : rich + ' xss=' + window.__xss };
  })()`);
  await shot('home-startwork.png');
  const shown = await wc.executeJavaScript(`(async () => { document.getElementById('swNew').click(); await new Promise(r => setTimeout(r, 300)); return !document.getElementById('swNewRow').hidden && !document.getElementById('swGo').hidden; })()`);
  wc.invalidate(); await sleep(500);
  if (!shown) { failed = true; lines.push('SMOKE FAIL + New branch did not show the form'); }
  await shot('home-ticket-new.png');
  await wc.executeJavaScript(`(() => { const b = document.querySelector('#dlg .dbox > .dbody'); b.scrollTop = b.scrollHeight; return true; })()`);
  await shot('home-ticket-bottom.png');
  await wc.executeJavaScript(`closeDialog(); openClone().then(() => true)`);
  await shot('home-clone.png');
  await wc.executeJavaScript(`closeDialog(); openIntegrations(null, 'jira').then(() => { document.getElementById('jiPrefs').open = true; document.getElementById('jiPush').open = true; return true; })`);
  await shot('home-integrations.png');
  // Sentry: the Integrations tab, then the view and the issue drawer with made-up issues (no network)
  const se = await wc.executeJavaScript(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), q = id => document.getElementById(id);
    closeDialog(); await wait(300);
    q('intSide').click(); await wait(500);
    document.querySelector('.itab[data-tab="sentry"]').click(); await wait(600);
    const card = !!(q('seTok') || q('seRepos'));
    closeDialog(); await wait(300);
    const now = Date.now(), P = { id: '1', slug: 'cpq-api', name: 'CPQ API' };
    const I = (id, type, value, culprit, level, sub, count, users) => ({ id, shortId: 'CPQ-API-' + id, title: type + ': ' + value, culprit, type, value, level, status: 'unresolved', substatus: sub,
      unhandled: level === 'fatal', count, users, firstSeen: now - 5 * 86400e3, lastSeen: now - 600e3, url: 'https://acme.sentry.io/issues/' + id + '/', project: P,
      trend: Array.from({ length: 24 }, (_, k) => (k * 7 + +id) % 5) });
    Object.assign(SE, { connected: true, org: 'acme', error: '', loading: false, proj: '', repos: { 1: { path: 'x', title: 'cpq-api' } }, list: [
      I('11', 'ErrorException', 'Undefined array key "id"', 'App\\\\Http\\\\Controllers\\\\QuoteController@show', 'error', 'new', 17, 3),
      I('12', 'QueryException', 'SQLSTATE[23000]: Integrity constraint violation', 'App\\\\Jobs\\\\SyncPrices@handle', 'fatal', 'regressed', 1204, 41),
      I('13', 'Warning', '<img src=x onerror="document.title=1">', 'App\\\\Services\\\\Pdf@render', 'warning', 'ongoing', 3, 1),
    ] });
    window.__view2 = VIEW;
    setView('sentry'); renderSentry();
    const rows = document.querySelectorAll('#slist .srow').length, groups = document.querySelectorAll('#slist .sgroup').length;
    const safe = !document.querySelector('#slist img');
    SI = { issue: SE.list[0], error: '', repo: null, repoTitle: 'cpq-api', detail: { ...SE.list[0], firstRelease: 'a1b2c3d4e5f60718293a', lastRelease: '', event: {
      id: 'e1', date: now - 600e3, message: '', environment: 'production', release: 'a1b2c3d4e5f60718293a',
      exceptions: [{ type: 'ErrorException', value: 'Undefined array key "id"', handled: false, frames: [
        { file: '/app/Http/Controllers/QuoteController.php', rel: 'app/Http/Controllers/QuoteController.php', fn: 'show', line: 31, inApp: true,
          context: [[29, '    $quote = Quote::find($id);'], [30, '    $items = $quote->items->toArray();'], [31, '    return $items["id"];'], [32, '}']] },
        { file: '/vendor/laravel/framework/src/Illuminate/Routing/Controller.php', fn: 'callAction', line: 54, inApp: false, context: [] },
        { file: '/vendor/laravel/framework/src/Illuminate/Routing/ControllerDispatcher.php', fn: 'dispatch', line: 43, inApp: false, context: [] },
        { file: '/app/Http/Middleware/Tenant.php', rel: null, fn: 'handle', line: 18, inApp: true, context: [[18, '    return $next($request);']] },
      ] }],
      breadcrumbs: [{ at: now - 601e3, category: 'db.sql.query', level: 'info', message: 'select * from quotes where id = ?' }],
      request: { method: 'GET', url: 'https://app.acme.io/quotes/7' },
      tags: [{ key: 'environment', value: 'production' }, { key: 'php', value: '8.3.4' }], user: { id: '9', email: 'c@acme.io', name: '' },
    } } };
    renderSentryIssue(); await wait(400);
    const d = q('dlg');
    return { card, rows, groups, safe, frames: d.querySelectorAll('.sframe').length, open: d.querySelectorAll('[data-sfile]').length,
      hot: d.querySelectorAll('.sctx .hot').length, lib: d.querySelectorAll('.slib').length, acts: d.querySelectorAll('[data-sact]').length, count: q('nSentry').textContent };
  })()`);
  await shot('home-sentry-issue.png');
  await wc.executeJavaScript(`closeDialog(); true`);
  await sleep(300);
  await shot('home-sentry.png');
  const seOk = se.card && se.rows === 3 && se.groups === 1 && se.safe && se.frames === 4 && se.open === 1 && se.hot === 2 && se.lib === 1 && se.acts === 3 && se.count === '3';
  if (!seOk) failed = true;
  lines.push(`SMOKE SENTRY ${seOk ? 'OK' : 'FAIL'} card=${se.card} rows=${se.rows} groups=${se.groups} htmlSafe=${se.safe} frames=${se.frames} openable=${se.open} hotLines=${se.hot} libFolds=${se.lib} actions=${se.acts} navCount=${se.count}`);
  await wc.executeJavaScript(`Object.assign(SE, { list: null, connected: null, repos: {} }); SI = null; setView(window.__view2); loadSentry(); true`);
  await wc.executeJavaScript(`closeDialog(); ISS.list = null; ISS.connected = null; GH.list = null; GH.connected = null; setView(window.__view); loadIssues(); true`);
  lines.push(`SMOKE GITHUB VIEW rows=${gh.rows} open=${gh.open} clone=${gh.clone}`);
  if (gh.rows !== 3 || gh.open + gh.clone !== 3) failed = true;
  const jiraOk = jr.card && jr.preview === 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items' && jr.shown === 3 && jr.groups === 2
    && sw.branch === 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items-2' && sw.existing === 1 && sw.repos === SMOKE.length && sw.bases > 0 && !sw.error && sw.safe && sw.meta >= 10 && sw.buttons === 0 && sw.formHidden && sw.newButton;
  if (!jiraOk) failed = true;
  lines.push(`SMOKE JIRA ${jiraOk ? 'OK' : 'FAIL'} card=${jr.card} preview=${jr.preview} issues=${jr.shown} groups=${jr.groups} startBranch=${sw.branch} repos=${sw.repos}`
    + ` existingBranches=${sw.existing} baseChoices=${sw.bases} branchesFirst=${sw.formHidden && sw.newButton} ticketFields=${sw.meta} htmlSafe=${sw.safe} startButtons=${sw.buttons}${sw.error ? ' error=' + sw.error : ''}${sw.rich ? ' rich=' + sw.rich : ''}`);
  // GG_SMOKE_CLONE="url|parent|name;...": clone through the real Home API (progress + result)
  for (const spec of (process.env.GG_SMOKE_CLONE || '').split(';').filter(Boolean)) {
    const [url, parent, name] = spec.split('|');
    const t0 = Date.now();
    const r = await W.win.webContents.executeJavaScript(`(async () => {
      let n = 0; window.homeApi.onCloneProgress(() => n++);
      const r = await window.homeApi.clone(${JSON.stringify({ url, parent, name })});
      return { ...r, progress: n };
    })()`);
    if (!r.ok) failed = true;
    lines.push(`SMOKE CLONE ${r.ok ? 'OK' : 'FAIL'} ${url} -> ${r.path || parent} side=${locate(parent).side} progress=${r.progress} ${Date.now() - t0}ms ${r.error || ''}`);
  }
  for (const p of SMOKE) {
    const R = showRepo(W, p);
    const r = await R.ready;
    if (!r.ok) { failed = true; lines.push(`SMOKE FAIL [${p}] ${r.error}`); continue; }
    await sleep(3000);
    const pg = await R.view.webContents.executeJavaScript(
      `(async () => {
        const wait = ms => new Promise(r => setTimeout(r, ms)), q = s => document.querySelector(s), b = document.body;
        const pg = { rows: document.querySelectorAll('#rows .row').length, side: document.querySelectorAll('#side .sb-item').length, home: !q('#home')?.hidden };
        // the sidebar's resize edge sits on its right border
        pg.sgrip = Math.abs(q('#sgrip').getBoundingClientRect().left + 4 - q('#side').getBoundingClientRect().right) < 2;
        // detail drawer: closed until a commit is clicked, file tree toggles, Esc closes it
        const before = b.classList.contains('drawer');
        q('#rows .row:not(.wip)[data-i]')?.click();
        await wait(1200);
        const files = document.querySelectorAll('#detail li[data-f]').length;
        const open = b.classList.contains('drawer') && !!q('#detail .dhead');
        q('#detail [data-dact="tree"]')?.click(); await wait(800);
        const dirs = document.querySelectorAll('#detail .trow').length, treeFiles = document.querySelectorAll('#detail li[data-f]').length;
        q('#detail [data-dact="tree"]')?.click(); await wait(500);
        document.activeElement?.blur();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        pg.drawer = (before ? 'open-at-start ' : '') + (open ? 'opens' : 'NOT-OPEN') + ' files=' + files + ' tree=' + dirs + 'dirs/' + treeFiles + 'files'
          + (b.classList.contains('drawer') ? ' NOT-CLOSED' : ' esc-closes');
        pg.drawerOk = !before && open && files === treeFiles && !b.classList.contains('drawer') && pg.sgrip;
        if (!pg.sgrip) pg.drawer += ' SIDEBAR-GRIP-MISPLACED';
        return pg;
      })()`);
    // Jira in the repository view, for real (connected Jira, a checked-out branch naming an issue
    // Jira knows): only reported, since it depends on your Jira; GG_SMOKE_SHOT adds screenshots
    const jv = await R.view.webContents.executeJavaScript(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms)), q = s => document.querySelector(s);
      for (let i = 0; i < 60 && q('#jpill') && q('#jpill').hidden; i++) await wait(100);
      const pill = q('#jpill') && !q('#jpill').hidden ? q('#jpill').innerText.replace(/\\s+/g, ' ') : '';
      // the current branch's panel: click it open, read its Jira key, close it again
      const cur = q('#side .sb-item.cur');
      let dots = [];
      if (cur) {
        cur.click(); await wait(300);
        dots = [...document.querySelectorAll('#sbpanel .sbm-jira .jkey')].map(a => a.textContent);
        if (q('#side .sb-item.cur.open')) q('#side .sb-item.cur').click();
      }
      let card = false, prefill = '';
      if (pill && q('#rows .row.wip')) {
        q('#rows .row.wip').click(); await wait(1200);
        card = !!q('#jcard.jcard'); prefill = q('#csum') ? q('#csum').value : '';
      }
      return { pill, dots, card, prefill };
    })()`);
    lines.push(`SMOKE JIRA REPO pill=${jv.pill || '-'} details=${jv.dots.join(', ') || '-'} card=${jv.card} prefill="${jv.prefill}"`);
    // Sentry in the repository view: the pill is there (shown only with a connected Sentry and a project)
    const sv = await R.view.webContents.executeJavaScript(`(() => { const p = document.querySelector('#spill'); return { pill: !!p, text: p && !p.hidden ? p.innerText.replace(/\\s+/g, ' ') : '' }; })()`);
    if (!sv.pill) failed = true;
    lines.push(`SMOKE SENTRY REPO ${sv.pill ? 'OK' : 'FAIL'} pill=${sv.text || '(hidden)'}`);
    if (jv.pill) {
      // After Push, the whole way through Jira but without moving anything: "move it to" its own status
      const [key, ...st] = jv.pill.split(' '), keep = state.jiraPrefs;
      state.jiraPrefs = { ...jiraPrefs(), afterPush: st.join(' ') };
      const ap = await R.view.webContents.executeJavaScript(`window.jiraApi.afterPush(${JSON.stringify('feature/' + key + '-smoke')})`);
      state.jiraPrefs = keep;
      lines.push(`SMOKE JIRA AFTER PUSH ${ap && ap.ok && ap.moved === false ? 'OK' : 'FAIL'} ${ap && (ap.reason || ap.error)}`);
    }
    if (process.env.GG_SMOKE_SHOT && jv.pill) {
      const step = async (js, name, ms = 1500) => {
        await R.view.webContents.executeJavaScript(js);
        await sleep(ms);
        await saveShot(R.view.webContents, `jira-${SMOKE.indexOf(p)}-${name}.png`, lines);
      };
      await step('true', 'card', 100);
      await step(`document.querySelector('#jcard [data-jmove]').click(); true`, 'move-menu');
      await step(`document.querySelector('#ctx').hidden = true; document.querySelector('#jpill').click(); true`, 'ticket', 2500);
      await R.view.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    }
    if (process.env.GG_SMOKE_SHOT) {
      // GG_SMOKE_SHOT=dir: screenshot of the drawer on a merge commit (or the first commit), list then tree view
      for (const tree of [false, true]) {
        await R.view.webContents.executeJavaScript(`(() => {
          const rows = [...document.querySelectorAll('#rows .row:not(.wip)[data-i]')];
          (rows.find(r => /Merge/.test(r.textContent)) || rows[0])?.click();
          setTimeout(() => { if (${tree}) document.querySelector('#detail [data-dact="tree"]')?.click(); }, 900);
        })()`);
        await sleep(1800);
        await saveShot(R.view.webContents, `drawer-${SMOKE.indexOf(p)}-${tree ? 'tree' : 'list'}.png`, lines);
        if (tree) await R.view.webContents.executeJavaScript(`document.querySelector('#detail [data-dact="tree"]')?.click()`);
      }
      // toolbar states the repo may not be in: fetching, commits to pull, commits to push (shown, not real)
      await R.view.webContents.executeJavaScript(`(() => {
        const q = s => document.querySelector(s);
        q('#fetch').classList.add('busy'); q('#fetchS').textContent = 'Fetching…';
        q('#pull').classList.add('hot'); q('#pullN').textContent = '3';
        q('#push').classList.add('hot'); q('#pushN').textContent = '12';
        q('#pullMenu').hidden = false; // shows the pull mode menu (checkmark) in the same shot
      })()`);
      await sleep(300);
      await saveShot(R.view.webContents, `toolbar-${SMOKE.indexOf(p)}-states.png`, lines);
    }
    if (R.errors.length || !pg.drawerOk) failed = true;
    lines.push(`SMOKE ${R.errors.length || !pg.drawerOk ? 'FAIL' : 'OK'} [${p}] side=${locate(p).side} rows=${pg.rows} sidebar=${pg.side} homeButton=${pg.home} drawer: ${pg.drawer}`,
      ...R.errors.map(m => 'SMOKE ERROR ' + m));
    showHome(W);
  }
  if (W.repos.length) {
    const vb = W.repos[0].view.getBounds(), cb = W.win.getContentBounds();
    lines.push(`SMOKE LAYOUT view=${vb.height} content=${cb.height} inset=${W.inset || 0} ${vb.height === cb.height - (W.inset || 0) ? 'OK' : 'FAIL'}`);
  }
  if (W.homeErrors.length) { failed = true; lines.push(...W.homeErrors.map(m => 'SMOKE HOME ERROR ' + m)); }
  console.log(lines.join('\n'));
  app.exit(failed ? 1 : 0);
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
    if (IS_WIN) app.setAppUserModelId('io.evolvegraph.desktop');
    loadState();
    // pages only ever need the clipboard (copy commit hash)
    session.defaultSession.setPermissionRequestHandler((_, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    startUpdates();
    buildMenu();
    const W = createWindow({ repo: REPO_ARG });
    if (SMOKE) smokeRun(W);
  });
  app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });
  app.on('activate', () => { if (!windows.size) createWindow(); });
  app.on('before-quit', () => { for (const W of windows.values()) for (const r of W.repos) stopServer(r.child); });
}
