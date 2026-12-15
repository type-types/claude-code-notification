const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');
const diag = require('./diag');

class Settings {
  constructor(cfg, border, sessions, dock) {
    this.cfg = cfg;
    this.border = border;
    this.sessions = sessions;
    this.dock = dock;
    this.win = null;

    ipcMain.on('open-settings', (event, anchor) => {
      if (event.sender === this.dock.win?.webContents) this.open(anchor);
    });
    ipcMain.handle('settings-get', (event) => {
      this.checkSender(event);
      return this.state();
    });
    ipcMain.handle('settings-set', (event, key, value) => {
      this.checkSender(event);
      if (!['muted', 'idleGlow', 'openAtLogin'].includes(key) || typeof value !== 'boolean') {
        throw new Error('설정 값이 올바르지 않습니다.');
      }
      if (key === 'openAtLogin') {
        app.setLoginItemSettings({ openAtLogin: value });
      } else {
        this.cfg.set(key, value);
        if (key === 'idleGlow') {
          this.border.setPending(this.sessions.pendingCount());
        }
      }
      diag.log('interaction', 'setting changed', { key, value });
      return this.state();
    });
    ipcMain.on('settings-close', (event) => {
      if (event.sender === this.win?.webContents) this.win.close();
    });
    ipcMain.on('settings-quit', (event) => {
      if (event.sender === this.win?.webContents) {
        diag.log('interaction', 'quit requested', { source: 'settings' });
        app.quit();
      }
    });
  }

  checkSender(event) {
    if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) {
      throw new Error('설정 창에서만 변경할 수 있습니다.');
    }
  }

  state() {
    return {
      muted: !!this.cfg.get('muted'),
      idleGlow: !!this.cfg.get('idleGlow'),
      openAtLogin: !!app.getLoginItemSettings().openAtLogin,
    };
  }

  open(anchor) {
    diag.log('interaction', 'settings opened', { reused: !!this.win && !this.win.isDestroyed() });
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      this.win.focus();
      return;
    }
    const dockBounds = this.dock.win.getBounds();
    const wa = screen.getDisplayMatching(dockBounds).workArea;
    const width = 360;
    const height = 380;
    const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
    const rect = anchor && [anchor.left, anchor.right, anchor.top].every(Number.isFinite) ? anchor :
      { left: dockBounds.width, right: dockBounds.width, top: this.cfg.get('ctrlY') || 14 };
    const left = dockBounds.x + Math.round(rect.left) - width - 12;
    const right = dockBounds.x + Math.round(rect.right) + 12;
    const win = new BrowserWindow({
      title: 'CC Notify 설정',
      show: false,
      width,
      height,
      x: clamp(left >= wa.x ? left : right, wa.x, wa.x + wa.width - width),
      y: clamp(dockBounds.y + Math.round(rect.top), wa.y, wa.y + wa.height - height),
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'settings.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      diag.log('interaction', 'settings closed');
      this.win = null;
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'settings', 'settings.html'));
  }
}

module.exports = Settings;
