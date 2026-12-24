const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  getCfg: () => ipcRenderer.invoke('cfg:get'),
  setCfg: (c) => ipcRenderer.invoke('cfg:set', c),
  getJournal: () => ipcRenderer.invoke('journal:get'),
  setJournal: (j) => ipcRenderer.invoke('journal:set', j),
  feedGet: (args) => ipcRenderer.invoke('feed:get', args),
  feedStatus: () => ipcRenderer.invoke('feed:status'),
  feedLog: () => ipcRenderer.invoke('feed:log'),
  click: (args) => ipcRenderer.invoke('qx:click', args)
});
