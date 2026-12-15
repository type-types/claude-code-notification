const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onState: (cb) => ipcRenderer.on('state', (_e, list) => cb(list)),
  onGlass: (cb) => { ipcRenderer.on('glass-enabled', (_e, enabled, pigment) => cb(enabled, pigment)); },
  syncGlass: (rects) => ipcRenderer.send('sync-glass', rects),
  focus: (cwd) => ipcRenderer.send('focus', cwd),
  dismiss: (cwd) => ipcRenderer.send('dismiss', cwd),
  menu: (cwd) => ipcRenderer.send('widget-menu', cwd),
  setY: (map) => ipcRenderer.send('set-card-y', map),
  setPlacement: (key, side, x) => ipcRenderer.send('set-placement', key, side, x),
  openUsage: (service) => ipcRenderer.send('open-usage', service),
  setCtrlY: (y) => ipcRenderer.send('set-ctrl-y', y),
  setOpacity: (v) => ipcRenderer.send('set-opacity', v),
  openSettings: (anchor) => ipcRenderer.send('open-settings', anchor),
  mouseCapture: (on) => ipcRenderer.send('mouse-capture', on),
  diag: (tag, event, data) => ipcRenderer.send('diag', tag, event, data),
});
