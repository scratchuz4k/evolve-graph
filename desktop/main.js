'use strict';
/*
 * git-graph desktop shell.
 *
 * Each window shows one repository and owns one git-graph server process. On Windows the
 * server runs inside WSL (`wsl.exe -d <distro> -- python3 server.py ...`), so git works on the
 * Linux filesystem at native speed. The server is started with --exit-with-stdin: when the
 * window closes we close its stdin and it exits, so nothing is left running.
 */
const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const DEV = process.argv.includes('--dev');
const SMOKE = process.env.GG_SMOKE || null; // repo path: open it, print "SMOKE OK <url>", quit
const REPO_ARG = (process.argv.find(a => a.startsWith('--repo=')) || '').slice(7) || null;
const PROJECT = path.resolve(__dirname, '..'); // folder holding server.py and web/
const ICON = path.join(PROJECT, 'web', 'icon-512.png');
const WSL_UNC = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/i;
const START_TIMEOUT = 30000;

// ------------------------------------------------------------------ persisted state

let state = { recent: [], bounds: null, maximized: false };
const stateFile = () => path.join(app.getPath('userData'), 'state.json');
function loadState() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; } catch { /* first run */ }
}
function saveState() {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  } catch { /* not fatal */ }
}
function addRecent(p) {
  state.recent = [p, ...state.recent.filter(x => x.toLowerCase() !== p.toLowerCase())].slice(0, 12);
  saveState();
}

// ------------------------------------------------------------------ paths

/** Where to run for a path: {distro, path} where path is as seen inside WSL (or the OS). */
function locate(p) {
  if (!IS_WIN) return { distro: null, path: p };
  const m = WSL_UNC.exec(p);
  if (m) return { distro: m[1], path: m[2].replace(/\\/g, '/') || '/' };
  const d = /^([a-z]):\\?(.*)$/i.exec(p);
  if (d) return { distro: null, path: `/mnt/${d[1].toLowerCase()}/${d[2].replace(/\\/g, '/')}` };
  return { distro: null, path: p.replace(/\\/g, '/') };
}
function defaultOpenDir() {
  if (state.recent[0]) return path.dirname(state.recent[0]);
  return IS_WIN ? '\\\\wsl.localhost\\' : app.getPath('home'); // WSL distros: where repos usually live
}

// ------------------------------------------------------------------ server processes

const decode = b => { const s = b.toString('utf8'); return s.includes('\u0000') ? b.toString('utf16le') : s; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try { child.stdin.end(); } catch { /* already closed */ }
  setTimeout(() => { if (child.exitCode === null) child.kill(); }, 2000);
}

/** Start a server for `repo`. Resolves {child, url} once the API answers from this side. */
function startServer(repo) {
  return new Promise((resolve, reject) => {
    const srv = locate(path.join(PROJECT, 'server.py')), r = locate(repo);
    if (srv.distro && r.distro && srv.distro.toLowerCase() !== r.distro.toLowerCase()) {
      return reject(new Error(`The repository is in WSL distro "${r.distro}" but git-graph is installed in "${srv.distro}".`));
    }
    const args = ['-u', srv.path, r.path, '--no-open', '--port', '0', '--exit-with-stdin', ...(DEV ? ['--dev'] : [])];
    const distro = r.distro || srv.distro;
    const child = IS_WIN
      ? spawn('wsl.exe', [...(distro ? ['-d', distro] : []), '--', 'python3', ...args], { windowsHide: true })
      : spawn('python3', args);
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
      fail('The git-graph server started but is not reachable from this side.');
    });
    child.on('error', e => fail(IS_WIN ? `Could not run wsl.exe: ${e.message}` : `Could not run python3: ${e.message}`));
    child.on('exit', code => fail(err.trim() || `The git-graph server exited (code ${code}).`));
  });
}

// ------------------------------------------------------------------ windows

const wins = new Map(); // BrowserWindow.id -> {win, child, repo, url, token}
const entryOf = w => (w ? wins.get(w.id) : null);

function createWindow(repo) {
  const b = state.bounds || {};
  const win = new BrowserWindow({
    width: b.width || 1440, height: b.height || 900, x: b.x, y: b.y,
    minWidth: 760, minHeight: 480, show: false, title: 'git-graph',
    backgroundColor: '#1b1d23', icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  if (state.maximized) win.maximize();
  const entry = { win, child: null, repo: null, url: null, token: 0, consoleErrors: [] };
  wins.set(win.id, entry);
  if (SMOKE) {
    win.webContents.on('console-message', (e, level, message) => {
      const lvl = e && e.level !== undefined ? e.level : level, msg = e && e.message !== undefined ? e.message : message;
      if (lvl === 'error' || lvl === 3) entry.consoleErrors.push(msg);
    });
  }
  lockDown(entry);
  win.once('ready-to-show', () => win.show());
  win.on('close', () => {
    state.maximized = win.isMaximized();
    state.bounds = win.getNormalBounds();
    saveState();
  });
  win.on('closed', () => { stopServer(entry.child); wins.delete(win.id); });
  if (repo) openRepo(entry, repo); else showStart(entry);
  return entry;
}

function showStart(entry, query = {}) {
  entry.win.loadFile(path.join(__dirname, 'start.html'), { query });
}

async function openRepo(entry, repo) {
  const tok = ++entry.token;
  stopServer(entry.child);
  Object.assign(entry, { child: null, url: null, repo });
  showStart(entry, { loading: repo });
  entry.win.setTitle(path.basename(repo) + ' · git-graph');
  try {
    const { child, url } = await startServer(repo);
    if (tok !== entry.token || entry.win.isDestroyed()) return stopServer(child);
    Object.assign(entry, { child, url });
    child.on('exit', () => { if (entry.child === child && !entry.win.isDestroyed()) serverDied(entry); });
    addRecent(repo);
    buildMenu();
    await entry.win.loadURL(url);
    if (SMOKE) {
      // let the page run its first load, then report what it rendered and any script errors
      await new Promise(r => setTimeout(r, 2500));
      const probe = await entry.win.webContents.executeJavaScript(
        `({ rows: document.querySelectorAll('#rows .row').length, side: document.querySelectorAll('#side .sb-item').length,
            detail: (document.querySelector('#detail') || {}).innerText?.slice(0, 60) || '' })`);
      const errs = entry.consoleErrors || [];
      console.log(`SMOKE ${errs.length ? 'FAIL' : 'OK'} ${url} rows=${probe.rows} sidebar=${probe.side} detail=${JSON.stringify(probe.detail)}`);
      errs.forEach(m => console.log('SMOKE ERROR ' + m));
      app.exit(errs.length ? 1 : 0);
    }
  } catch (e) {
    if (tok !== entry.token || entry.win.isDestroyed()) return;
    entry.repo = null;
    showStart(entry, { error: e.message, repo });
    if (SMOKE) { console.error('SMOKE FAIL ' + e.message); app.exit(1); }
  }
}

async function serverDied(entry) {
  entry.child = null;
  const { response } = await dialog.showMessageBox(entry.win, {
    type: 'error', title: 'git-graph', message: 'The git-graph server for this window stopped.',
    detail: entry.repo, buttons: ['Restart', 'Close window'], defaultId: 0, cancelId: 1,
  });
  if (entry.win.isDestroyed()) return;
  if (response === 0) openRepo(entry, entry.repo); else entry.win.close();
}

async function pickRepo(entry) {
  const r = await dialog.showOpenDialog(entry ? entry.win : undefined, {
    title: 'Open repository', defaultPath: defaultOpenDir(), properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return;
  openIn(entry, r.filePaths[0]);
}
function openIn(entry, repo) { if (entry) openRepo(entry, repo); else createWindow(repo); }

/** Keep windows on our own pages; links to the web open in the default browser. */
function lockDown(entry) {
  const wc = entry.win.webContents;
  const ours = url => url.startsWith('file:') || (entry.url && url.startsWith(entry.url));
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !ours(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!ours(url)) e.preventDefault(); });
}

// ------------------------------------------------------------------ menu + IPC

function buildMenu() {
  const recent = state.recent.map(p => ({ label: p, click: (_, w) => openIn(entryOf(w), p) }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(IS_MAC ? [{ role: 'appMenu' }] : []),
    {
      label: 'File', submenu: [
        { label: 'Open Repository…', accelerator: 'CmdOrCtrl+O', click: (_, w) => pickRepo(entryOf(w)) },
        {
          label: 'Open Recent', submenu: recent.length
            ? [...recent, { type: 'separator' }, { label: 'Clear Recent', click: () => { state.recent = []; saveState(); buildMenu(); } }]
            : [{ label: 'No recent repositories', enabled: false }],
        },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(null) },
        { type: 'separator' },
        {
          label: IS_WIN ? 'Show in Explorer' : 'Show in File Manager',
          click: (_, w) => { const e = entryOf(w); if (e && e.repo) shell.openPath(e.repo); },
        },
        { type: 'separator' },
        IS_MAC ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'View', submenu: [
        { role: 'reload' },
        {
          // the page reloads from disk, but the server keeps running its old code until restarted
          label: 'Restart Server', accelerator: 'CmdOrCtrl+Shift+R',
          click: (_, w) => { const e = entryOf(w); if (e && e.repo) openRepo(e, e.repo); },
        },
        {
          // picks up changes to desktop/*.js too (reopens the last repo)
          label: 'Restart App', accelerator: 'CmdOrCtrl+Alt+R',
          click: () => { app.relaunch(); app.quit(); },
        },
        { role: 'toggleDevTools' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}

function senderEntry(e) { return entryOf(BrowserWindow.fromWebContents(e.sender)); }
ipcMain.handle('gg:open', e => pickRepo(senderEntry(e)));
ipcMain.handle('gg:recent', () => state.recent);
// The page asks for this when it finds the server running older code than itself.
ipcMain.handle('gg:restartServer', e => {
  const en = senderEntry(e);
  if (!en || !en.repo || Date.now() - (en.restartedAt || 0) < 15000) return false; // no restart loops
  en.restartedAt = Date.now();
  openRepo(en, en.repo);
  return true;
});
ipcMain.handle('gg:openRecent', (e, p) => {
  if (typeof p === 'string' && state.recent.includes(p)) openIn(senderEntry(e), p); // only paths we stored
});

// ------------------------------------------------------------------ app lifecycle

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const e = [...wins.values()][0];
    if (!e) return createWindow(state.recent[0] || null);
    if (e.win.isMinimized()) e.win.restore();
    e.win.focus();
  });
  app.whenReady().then(() => {
    if (IS_WIN) app.setAppUserModelId('io.gitgraph.desktop');
    loadState();
    // pages only ever need the clipboard (copy commit hash)
    session.defaultSession.setPermissionRequestHandler((_, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    buildMenu();
    createWindow(SMOKE || REPO_ARG || state.recent[0] || null);
  });
  app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });
  app.on('activate', () => { if (!wins.size) createWindow(state.recent[0] || null); });
  app.on('before-quit', () => { for (const e of wins.values()) stopServer(e.child); });
}
