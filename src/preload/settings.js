const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settings', {
  get: () => ipcRenderer.invoke('settings-get'),
  set: (key, value) => ipcRenderer.invoke('settings-set', key, value),
  close: () => ipcRenderer.send('settings-close'),
  quit: () => ipcRenderer.send('settings-quit'),
});
