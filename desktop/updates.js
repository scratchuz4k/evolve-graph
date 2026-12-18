'use strict';
/*
 * Updates for the installed app (Windows installer): looks at the repository's GitHub releases,
 * downloads a newer version in the background and installs it when you say so (the bottom bar's
 * "Restart to update") or when you quit. It never restarts the app by itself.
 * electron-updater does the work; this keeps the one state the bottom bar shows.
 */
const path = require('node:path');

const FIRST = 10000, EVERY = 4 * 3600000; // first check after the start, then every 4 hours
const SHOWN = 10000; // how long the answer to "Check for Updates" stays in the bar

/** Only a copy put there by the installer can be updated: not a run from source, not win-unpacked. */
function canUpdate({ packaged, platform, exe, name, exists }) {
  return packaged && platform === 'win32' && exists(path.win32.join(path.win32.dirname(exe), `Uninstall ${name}.exe`));
}

const firstLine = e => String((e && e.message) || e).split('\n')[0].trim().slice(0, 160);

/**
 * `updater`: electron-updater's autoUpdater. `send(state)` is called on every change with
 * {state, version, percent, error}; state is one of
 *   idle | checking | downloading | ready | none (up to date) | error
 * Automatic checks only ever show downloading and ready: being offline is not worth a message.
 */
function createUpdates({ updater, send }) {
  let s = { state: 'idle', version: null, percent: 0, error: null };
  let busy = false, manual = false, clear = 0;

  const set = next => {
    clearTimeout(clear);
    s = { state: 'idle', version: null, percent: 0, error: null, ...next };
    if (s.state === 'none' || s.state === 'error') { clear = setTimeout(() => set({}), SHOWN); clear.unref?.(); }
    send(s);
  };
  const failed = e => {
    if (s.state === 'ready' || !busy) return; // reported twice: as an event and as a rejection
    busy = false;
    set(manual ? { state: 'error', error: firstLine(e) } : {});
  };

  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('update-available', i => set({ state: 'downloading', version: i.version }));
  updater.on('update-not-available', () => { busy = false; set(manual ? { state: 'none' } : {}); });
  updater.on('download-progress', p => {
    const percent = Math.floor(p.percent);
    if (s.state === 'downloading' && percent !== s.percent) set({ ...s, percent });
  });
  updater.on('update-downloaded', i => { busy = false; set({ state: 'ready', version: i.version }); });
  updater.on('error', failed);

  async function check(byHand = false) {
    if (s.state === 'ready') return send(s); // one at a time: a newer one is found after the restart
    if (byHand) manual = true;
    if (busy) { if (byHand && s.state === 'idle') set({ state: 'checking' }); return; }
    busy = true;
    manual = byHand;
    if (byHand) set({ state: 'checking' });
    try {
      const r = await updater.checkForUpdates();
      if (r && r.downloadPromise) await r.downloadPromise;
    } catch (e) { failed(e); }
  }

  return {
    state: () => s,
    check,
    start() {
      setTimeout(check, FIRST).unref?.();
      setInterval(check, EVERY).unref?.();
    },
    /** Quit, install without questions, start again. */
    restart() { if (s.state === 'ready') updater.quitAndInstall(true, true); },
  };
}

module.exports = { canUpdate, createUpdates };
