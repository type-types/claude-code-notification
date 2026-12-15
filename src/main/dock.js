const { BrowserWindow, screen } = require('electron');
const path = require('path');
const diag = require('./diag');
const attachGlass = require('./glass');

// 메인 디스플레이 작업 영역 안에서 카드가 양쪽 가장자리를 자유롭게 오간다.
// 평소에는 마우스 이벤트를 아래 앱으로 통과시키고(forward로 hover는 감지),
// 커서가 카드 위에 있을 때만 renderer의 요청으로 이벤트를 받는다.
class Dock {
  constructor() {
    this.win = null;
    this.lastList = [];
  }

  create() {
    const wa = screen.getPrimaryDisplay().workArea;
    // show: false + showInactive: 기본 show true로 창을 만들면 focusable false여도
    // macOS가 앱을 활성화해서 앞에 있던 창의 키보드 포커스를 뺏는다 (실측 확인)
    this.win = new BrowserWindow({
      show: false,
      ...wa,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
      hiddenInMissionControl: true,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'dock.js'),
      },
    });
    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.win.setIgnoreMouseEvents(true, { forward: true });
    attachGlass(this.win);
    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'dock', 'dock.html'));
    this.win.showInactive();
    this.win.webContents.on('did-finish-load', () => {
      diag.log('renderer', 'ready', { cards: this.lastList.cards?.length || 0 });
      this.send(this.lastList);
    });
    this.win.webContents.on('render-process-gone', (_event, details) => {
      this.setMouseCapture(false);
      diag.log('renderer', 'process gone', { reason: details.reason, exitCode: details.exitCode });
    });
    this.win.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame) diag.log('renderer', 'load failed', { code });
    });
    this.win.on('unresponsive', () => {
      this.setMouseCapture(false);
      diag.log('renderer', 'unresponsive');
    });
    this.win.on('responsive', () => diag.log('renderer', 'responsive'));
    diag.log('dock', 'created', { bounds: this.win.getBounds(), scaleFactor: screen.getPrimaryDisplay().scaleFactor });
    screen.on('display-metrics-changed', () => this.layout());
    screen.on('display-added', () => this.layout());
    screen.on('display-removed', () => this.layout());
  }

  layout() {
    if (!this.win || this.win.isDestroyed()) return;
    const wa = screen.getPrimaryDisplay().workArea;
    this.win.setBounds(wa);
    diag.log('dock', 'display layout changed', { bounds: this.win.getBounds() });
  }

  send(list) {
    this.lastList = list;
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('state', list);
  }

  setMouseCapture(on) {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.setIgnoreMouseEvents(!on, { forward: true });
  }
}

module.exports = Dock;
