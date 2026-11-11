// Exposes a tiny API to pages (start screen and the git-graph UI). Pages get no Node access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitGraph', {
  desktop: true,
  openRepo: () => ipcRenderer.invoke('gg:open'),
  recent: () => ipcRenderer.invoke('gg:recent'),
  openRecent: p => ipcRenderer.invoke('gg:openRecent', p),
  restartServer: () => ipcRenderer.invoke('gg:restartServer'),
  // branch / merge state for the tab bar
  report: info => ipcRenderer.send('gg:report', info),
});
