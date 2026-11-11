// Exposes a tiny API to pages (Home, the start screen and the git-graph UI). Pages get no Node access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitGraph', {
  desktop: true,
  home: () => ipcRenderer.invoke('gg:home'),
  openRepo: () => ipcRenderer.invoke('gg:open'),
  recent: () => ipcRenderer.invoke('gg:recent'),
  openRecent: p => ipcRenderer.invoke('gg:openRecent', p),
  restartServer: () => ipcRenderer.invoke('gg:restartServer'),
  report: info => ipcRenderer.send('gg:report', info),
});

// Home screen only (main.js refuses these from repo pages)
contextBridge.exposeInMainWorld('homeApi', {
  list: () => ipcRenderer.invoke('home:list'),
  status: () => ipcRenderer.invoke('home:status'),
  fetchAll: () => ipcRenderer.invoke('home:fetchAll'),
  open: p => ipcRenderer.invoke('home:open', p),
  openWindow: p => ipcRenderer.invoke('home:openWindow', p),
  add: () => ipcRenderer.invoke('home:add'),
  remove: p => ipcRenderer.invoke('home:remove', p),
  reveal: p => ipcRenderer.invoke('home:reveal', p),
  move: (p, to) => ipcRenderer.invoke('home:move', p, to),
  onUpdate: cb => ipcRenderer.on('home:update', (_, s) => cb(s)),
  onRefresh: cb => ipcRenderer.on('home:refresh', () => cb()),
});
