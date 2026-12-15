const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Config = require('../src/main/config');
const Border = require('../src/main/border');
const Settings = require('../src/main/settings');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notify-settings-'));
app.setPath('userData', userData);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await wait(30);
  }
  throw new Error('Timed out waiting for settings UI');
}

app.whenReady().then(async () => {
  // 자동 시작은 별도의 테스트 값으로 검증해 실제 macOS 설정을 보존한다.
  let openAtLogin = false;
  let loginWrites = 0;
  app.getLoginItemSettings = () => ({ openAtLogin });
  app.setLoginItemSettings = (state) => {
    openAtLogin = state.openAtLogin;
    loginWrites++;
  };
  const cfg = new Config();
  const border = new Border(cfg);
  const dock = { win: new BrowserWindow({
    show: false,
    width: 272,
    height: 700,
    webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, '..', 'src', 'preload', 'dock.js') },
  }) };
  const settings = new Settings(cfg, border, { pendingCount: () => 1 }, dock);
  await dock.win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'dock', 'dock.html'));
  dock.win.webContents.send('state', { cards: [], ctrlY: 40, opacity: 0.2, usage: null, usagePulse: 0 });
  await wait(100);
  await dock.win.webContents.executeJavaScript(`document.getElementById('toggle').click()`);
  await wait(320);

  const buttonInfo = await dock.win.webContents.executeJavaScript(`(() => {
    const slider = document.getElementById('op').getBoundingClientRect();
    const button = document.getElementById('settings').getBoundingClientRect();
    return { sliderRight: slider.right, buttonLeft: button.left, buttonRight: button.right,
             top: document.getElementById('ctrl').offsetTop };
  })()`);
  assert.ok(buttonInfo.buttonLeft > buttonInfo.sliderRight, 'settings sits to the right of opacity');
  assert.ok(buttonInfo.buttonRight <= 272, 'settings is fully inside the visible dock');

  // SVG까지 잡고 세로로 움직여도 설정 버튼은 패널 드래그를 시작하지 않는다.
  const dragCheck = await dock.win.webContents.executeJavaScript(`(() => {
    const icon = document.querySelector('#settings svg');
    icon.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 50 }));
    icon.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 80 }));
    const dragging = document.getElementById('ctrl').classList.contains('dragging');
    icon.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientY: 80 }));
    return dragging;
  })()`);
  assert.equal(dragCheck, false, 'clicking the settings icon does not drag the panel');

  const open = async () => {
    await dock.win.webContents.executeJavaScript(`document.getElementById('settings').click()`);
    await until(() => settings.win && !settings.win.webContents.isLoading());
    await until(() => settings.win.webContents.executeJavaScript(`!document.getElementById('muted').disabled`));
    return settings.win;
  };
  const popup = await open();
  const errors = [];
  popup.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3) errors.push(message);
  });
  const initial = await popup.webContents.executeJavaScript(`({
    muted: document.getElementById('muted').checked,
    idleGlow: document.getElementById('idleGlow').checked,
    openAtLogin: document.getElementById('openAtLogin').checked,
    focused: document.activeElement.id,
    fits: document.querySelector('footer').getBoundingClientRect().bottom <= innerHeight &&
          document.documentElement.scrollHeight <= innerHeight
  })`);
  assert.deepEqual(initial, { muted: false, idleGlow: true, openAtLogin: false, focused: 'muted', fits: true });
  assert.equal(popup.getOpacity(), 1, 'settings remains readable when dock opacity is 20%');
  assert.equal(await open(), popup, 'repeated clicks reuse one settings window');
  assert.equal(await dock.win.webContents.executeJavaScript(`document.getElementById('ctrl').offsetTop`), buttonInfo.top);
  assert.equal(await dock.win.webContents.executeJavaScript(`document.getElementById('ctrl').classList.contains('out')`), true);

  if (process.env.CC_NOTIFY_SCREENSHOT) {
    await wait(220);
    fs.writeFileSync(process.env.CC_NOTIFY_SCREENSHOT, (await popup.webContents.capturePage()).toPNG());
  }

  const change = async (id) => {
    await popup.webContents.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).click()`);
    await until(() => popup.webContents.executeJavaScript(`!document.getElementById('muted').disabled`));
    assert.equal(await popup.webContents.executeJavaScript(`document.activeElement.id`), id, 'focus stays on changed option');
  };
  await change('muted');
  assert.equal(cfg.get('muted'), true);
  assert.equal(JSON.parse(fs.readFileSync(cfg.file, 'utf8')).muted, true, 'mute is persisted');
  border.ensureWin();
  border.setPending(1);
  const oldBorder = border.win;
  await change('idleGlow');
  await wait(700);
  assert.equal(oldBorder.isDestroyed(), true, 'turning glow off removes the border');
  await change('idleGlow');
  assert.ok(border.win && !border.win.isDestroyed(), 'turning glow on recreates its window');
  await until(() => !border.win.webContents.isLoading());
  await until(() => border.win.webContents.executeJavaScript(`document.getElementById('idle').classList.contains('on')`));
  await change('openAtLogin');
  assert.equal(openAtLogin, true);
  assert.equal(loginWrites, 1, 'auto-start uses the login item API');
  await assert.rejects(popup.webContents.executeJavaScript(`window.settings.set('port', true)`), /설정 값/);
  await assert.rejects(popup.webContents.executeJavaScript(`window.settings.set('muted', 'false')`), /설정 값/);
  assert.equal(cfg.get('muted'), true, 'invalid requests leave settings intact');

  popup.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  await until(() => settings.win === null);
  assert.equal(dock.win.isDestroyed(), false, 'closing settings preserves the dock');
  const reopened = await open();
  assert.notEqual(reopened, popup);
  assert.equal(await reopened.webContents.executeJavaScript(`document.getElementById('muted').checked`), true);
  assert.equal(await reopened.webContents.executeJavaScript(`document.getElementById('openAtLogin').checked`), true);

  let quitRequested = false;
  app.once('before-quit', (event) => { event.preventDefault(); quitRequested = true; });
  await reopened.webContents.executeJavaScript(`document.getElementById('quit').click()`);
  await until(() => quitRequested);
  assert.deepEqual(errors, [], 'settings renderer has no errors');
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  fs.rmSync(userData, { recursive: true, force: true });
  console.log('Settings popup: layout, drag isolation, persistence, glow, login, reopen, Escape and quit passed');
  app.quit();
}).catch((error) => {
  console.error(error);
  fs.rmSync(userData, { recursive: true, force: true });
  app.exit(1);
});
