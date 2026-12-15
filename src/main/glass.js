const path = require('node:path');
const fs = require('node:fs');
const { app, nativeTheme } = require('electron');
const diag = require('./diag');

// 좌우로 숨은 카드의 좌표도 그대로 전달한다. 창 바깥 부분은 AppKit이 자른다.
function validRect(r) {
  if (!Array.isArray(r) || (r.length !== 6 && r.length !== 7) || !r.every(Number.isFinite)) return false;
  const [x, y, width, height, radius, opacity, tab = 0] = r;
  return Math.abs(x) <= 65536 && Math.abs(y) <= 65536 &&
    width > 0 && width <= 320 && height > 0 && height <= 4096 &&
    radius >= 0 && radius <= 64 && opacity >= 0 && opacity <= 1 && Math.abs(tab) <= Math.min(width, 64);
}

function attachGlass(win) {
  if (process.platform !== 'darwin' || parseInt(process.getSystemVersion(), 10) < 26) return;
  const web = win.webContents;
  let addon;
  try {
    const dir = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../build');
    addon = require(path.join(dir, 'glass.node'));
    if (addon.update(win.getNativeWindowHandle(), []) !== 0) throw new Error('unsupported');
  } catch (error) {
    diag.log('glass', 'unavailable', { reason: error.code || error.message });
    return;
  }

  let pigment = false;
  try {
    pigment = addon.loadPigment(fs.readFileSync(path.join(__dirname, '../renderer/dock/pigment.webp')));
  } catch (error) {
    diag.log('glass', 'paint fallback', { reason: error.code || error.name });
  }
  let ready = false;
  let enabled = false;
  let failed = false;
  let reported = false;
  function update(rects) {
    if (win.isDestroyed()) return;
    try {
      const count = addon.update(win.getNativeWindowHandle(), rects);
      // 화면 크기가 바뀌는 사이 창 밖으로 나간 영역은 AppKit에서 제외한다.
      if (count < 0) throw new Error('geometry rejected');
      if (count && !reported) {
        diag.log('glass', 'active', { count, pigment });
        reported = true;
      }
    } catch (error) {
      failed = true;
      enabled = false;
      try { addon.update(win.getNativeWindowHandle(), []); } catch {}
      if (ready && !web.isDestroyed()) web.send('glass-enabled', false);
      diag.log('glass', 'disabled', { reason: error.code || error.message });
    }
  }

  function configure() {
    if (!ready || failed || web.isDestroyed()) return;
    enabled = !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors;
    if (!enabled) update([]);
    web.send('glass-enabled', enabled, pigment);
  }
  function clear() {
    ready = enabled = false;
    if (!failed) update([]);
  }
  web.ipc.on('sync-glass', (event, rects) => {
    if (!enabled || event.senderFrame !== web.mainFrame) return;
    if (!Array.isArray(rects) || rects.length > 128 || !rects.every(validRect)) {
      update([]);
      return;
    }
    update(rects);
  });
  web.on('did-start-loading', clear);
  web.on('render-process-gone', clear);
  web.on('did-finish-load', () => { ready = true; configure(); });
  nativeTheme.on('updated', configure);
  win.once('closed', () => nativeTheme.removeListener('updated', configure));
}

module.exports = attachGlass;
