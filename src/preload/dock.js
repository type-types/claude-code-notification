const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onState: (cb) => ipcRenderer.on('state', (_e, list) => cb(list)),
  focus: (cwd) => ipcRenderer.send('focus', cwd),
  dismiss: (cwd) => ipcRenderer.send('dismiss', cwd),
  menu: (cwd) => ipcRenderer.send('widget-menu', cwd),
  setY: (map) => ipcRenderer.send('set-card-y', map),
  setCtrlY: (y) => ipcRenderer.send('set-ctrl-y', y),
  setOpacity: (v) => ipcRenderer.send('set-opacity', v),
  openSettings: () => ipcRenderer.send('open-settings'),
  mouseCapture: (on) => ipcRenderer.send('mouse-capture', on),
  diag: (tag, event, data) => ipcRenderer.send('diag', tag, event, data),
});
