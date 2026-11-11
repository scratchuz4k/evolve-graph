// API for the tab bar page (tabs.html). No Node access in the page itself.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tabsApi', {
  onState: cb => ipcRenderer.on('tabs:state', (_, s) => cb(s)),
  activate: id => ipcRenderer.send('tabs:activate', id),
  close: id => ipcRenderer.send('tabs:close', id),
  add: () => ipcRenderer.send('tabs:new'),
  move: (id, index) => ipcRenderer.send('tabs:move', id, index),
});
