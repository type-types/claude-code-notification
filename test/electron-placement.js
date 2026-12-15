const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const width = 980;
const height = 780;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-placement-'));
app.setPath('userData', profile);
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, description, timeout = 2000) {
  const limit = Date.now() + timeout;
  do {
    if (await check()) return;
    await wait(35);
  } while (Date.now() < limit);
  assert.fail(description);
}

function fixture(key, title, y, overrides = {}) {
  return {
    key, name: '웹사이트 개편', cwd: '/work/example', agent: key.startsWith('codex:') ? 'codex' : 'claude',
    threadTitle: title, y, working: true, front: false, alert: false, kind: '', bump: '',
    message: '', desc: '', err: '', stale: false, ...overrides,
  };
}

async function run() {
  const placements = [];
  const focus = [];
  const dismissed = [];
  const savedY = [];
  const opacity = [];
  const links = [];
  ipcMain.on('set-opacity', (_event, value) => opacity.push(value));
  ipcMain.on('open-usage', (_event, service) => links.push(service));
  ipcMain.on('set-placement', (_event, key, side, x) => placements.push({ key, side, x }));
  ipcMain.on('set-card-y', (_event, values) => savedY.push(values));
  ipcMain.on('focus', (_event, key) => focus.push(key));
  ipcMain.on('dismiss', (_event, key) => dismissed.push(key));

  const win = new BrowserWindow({
    show: false, frame: false, width, height, useContentSize: true, focusable: false,
    webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, '../src/preload/dock.js') },
  });
  const web = win.webContents;
  const errors = [];
  web.on('console-message', (_event, level, message) => {
    if (level >= 3) errors.push(message);
  });
  await win.loadFile(path.join(__dirname, '../src/renderer/dock/dock.html'));
  const send = (cards, extra = {}) => web.send('state', { cards, ctrlY: 14, opacity: 1, usage: null, usagePulse: 0, ...extra });
  const evaluate = (script) => web.executeJavaScript(script);
  const matches = (selector) => evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  const rect = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect().toJSON()');
  const card = (key) => '.card[data-key="' + key + '"]';
  const mouse = (type, x, y) => {
    const event = { type, x: Math.round(x), y: Math.round(y) };
    if (type !== 'mouseMove') Object.assign(event, { button: 'left', clickCount: 1 });
    web.sendInputEvent(event);
  };
  async function hit(selector) {
    const r = await rect(selector);
    const left = Math.max(0, r.left), right = Math.min(width, r.right);
    assert.ok(right - left >= 2, selector + ' must have a visible hit area');
    return { x: (left + right) / 2, y: r.top + Math.min(r.height / 2, 16) };
  }
  async function drag(from, dx, dy, fast = false) {
    mouse('mouseMove', from.x, from.y);
    await wait(20);
    mouse('mouseDown', from.x, from.y);
    const steps = fast ? 4 : 12;
    for (let i = 1; i <= steps; i++) {
      await wait(fast ? 7 : 55);
      mouse('mouseMove', from.x + dx * i / steps, from.y + dy * i / steps);
    }
    if (!fast) await wait(95);
    mouse('mouseUp', from.x + dx, from.y + dy);
    await wait(50);
    mouse('mouseMove', width / 2, height - 12);
    await wait(490);
  }
  function saved(key, side) {
    const entry = placements.filter(p => p.key === key).at(-1);
    assert.equal(entry?.side, side, 'saved side for ' + key + ', got ' + JSON.stringify(entry));
    assert.ok(Number.isFinite(entry.x) && entry.x >= 0 && entry.x <= 1, 'saved normalized horizontal position');
  }

  const moving = fixture('codex:placement-review', '검색 결과 정렬', 170);
  const fixed = fixture('claude-fixture', '메뉴 키보드 이동', 540);
  const movingCard = card(moving.key);
  send([moving, fixed]);
  await until(() => matches(movingCard + '.working'), 'working session was rendered');
  assert.ok(await matches('#op'), 'opacity control is available');
  await wait(430);
  await drag(await hit(movingCard), -380, 8);
  saved(moving.key, 'float');
  let r = await rect(movingCard);
  assert.ok(r.left > 0 && r.right < width, 'floating card stays entirely on screen');
  await drag(await hit('#toggle'), -335, 35);
  saved('__ctrl', 'float');
  r = await rect('#ctrl');
  assert.ok(r.left >= 0 && r.right <= width, 'floating main panel is on screen');

  await drag(await hit(movingCard), -90, 3, true);
  saved(moving.key, 'left');
  r = await rect(movingCard);
  assert.ok(r.left < 0 && r.right >= 12 && r.right < 64, 'left dock exposes a clickable strip');
  await drag(await hit(movingCard), 100, 1, true);
  saved(moving.key, 'right');
  r = await rect(movingCard);
  assert.ok(r.right > width && width-r.left >= 12 && width-r.left < 64, 'right dock exposes a clickable strip');
  savedY.length = 0;
  await drag(await hit(movingCard), 0, 75);
  saved(moving.key, 'right');
  assert.ok((await rect(movingCard)).top > r.top + 50, 'a vertical edge drag still changes height');
  assert.ok(savedY.some(ys => Number.isFinite(ys[moving.key])), 'vertical position persisted');
  assert.deepEqual(focus, [], 'drag gestures never open a session');
  assert.deepEqual(dismissed, []);

  const doneItem = fixture('codex:done-preview', '검색 화면 회귀 테스트', 230, {
    alert: true, working: false, kind: 'done', bump: 'complete:0', alertTs: Date.now(), message: '작업 완료',
    desc: '최근 수정순 정렬을 확인했습니다.', placement: {side:'right',x:1},
  });
  const permissionItem = fixture('claude-permission', '키보드 탐색 검증', 500, {
    alert: true, working: false, kind: 'permission', bump: 'approval:0', alertTs: Date.now(), message: '승인이 필요합니다.',
  });
  const doneCard = card(doneItem.key), permissionCard = card(permissionItem.key);
  const open = doneCard + '.alert.done.out';
  const refresh = () => send([doneItem,permissionItem]);
  refresh();
  await until(() => matches(open), 'new completion opens a preview');
  await wait(1050);
  refresh();
  await wait(800);
  assert.ok(await matches(open), 'completion preview is still visible during its initial interval');
  refresh();
  await wait(850);
  refresh();
  await until(() => matches(doneCard + '.alert.done:not(.out)'), 'same-bump updates must not renew the preview', 1200);
  doneItem.bump = 'complete:1';
  refresh();
  await wait(80);
  assert.ok(await matches(doneCard + '.folded-done:not(.out)'), 'reminders do not repeat a completion preview');
  assert.ok(await matches(permissionCard + '.alert.out'), 'unresolved permissions remain expanded');
  await wait(340);
  const tab = await hit(doneCard);
  mouse('mouseMove', tab.x, tab.y);
  await until(() => matches(open), 'hover reopens the completed card');
  mouse('mouseMove', width / 2, height - 12);
  await until(() => matches(doneCard + '.alert.done:not(.out)'), 'leaving restores the tab without marking it read');
  assert.deepEqual(focus, []);
  assert.deepEqual(dismissed, []);
  await wait(320);
  const click = await hit(doneCard);
  mouse('mouseMove', click.x, click.y);
  await wait(40);
  mouse('mouseDown', click.x, click.y);
  mouse('mouseUp', click.x, click.y);
  await until(() => focus.length > 0, 'clicking a completed session opens its window');
  assert.deepEqual(focus, [doneItem.key]);
  assert.deepEqual(dismissed, []);

  const weekly = { key:'codex:primary', agent:'codex', windowMinutes:10080, label:'주간',
    percent:17, asOf:Date.now(), resetsAt:new Date(Date.now() + 3600000).toISOString() };
  const stale = { key:'session', label:'세션', percent:0, asOf:Date.now(), expired:true };
  send([moving, permissionItem], { usage:[stale, weekly], usageError:'login' });
  await until(() => matches('.uHead button.problem'), 'login problem is visible');
  assert.match(await evaluate("document.querySelector('.uNotice').textContent"), /claude auth login/);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.uPct'), e => e.textContent)"), ['17%']);
  assert.ok(!(await evaluate("document.querySelector('#tPct').textContent")).includes('0%'));
  send([moving, permissionItem], { usage:[{...stale, expired:false, source:'statusline'}, weekly], usageError:'login' });
  await until(() => matches('.uRow[data-brand="claude"]'), 'an actual zero is rendered');
  assert.ok(await matches('.uHead button.problem'), 'partial statusline data preserves the weekly lookup error');
  const changeOpacity = value => evaluate(`{
    const slider = document.querySelector('#op');
    slider.value = ${value};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }`);
  await changeOpacity(65);
  await until(() => opacity.at(-1) === 0.65, 'opacity IPC uses a fraction');
  assert.equal(await evaluate("document.querySelector('#opValue').textContent"), '65%');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.card.working')).opacity"), '0.65');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.card.alert')).opacity"), '1');
  await changeOpacity(100);
  await evaluate("document.getElementById('gemini').click()");
  await until(() => links.includes('gemini'), 'Gemini shortcut reaches the main process');

  if (process.env.CC_NOTIFY_CARDS_SCREENSHOT) {
    const samples = [
      fixture('codex:sample-review', '검색 결과 정렬', 225, { placement:{side:'float',x:.58} }),
      fixture('claude-design', '메뉴 키보드 이동', 420, { placement:{side:'left',x:0}, front:true }),
      { ...doneItem, key:'codex:sample-done', y:360, bump:'sample:0', alertTs:Date.now() },
    ];
    const now = Date.now();
    const sampleLimit = (key, label, percent, remainingMs) => ({
      key, label, percent, asOf: now, resetsAt: new Date(now + remainingMs).toISOString(),
    });
    const usage = [
      sampleLimit('session', '세션', 43, 7800000),
      sampleLimit('weekly_all', '주간', 28, 270000000),
      {...sampleLimit('codex:primary', '주간', 16, 460000000), agent:'codex', windowMinutes:10080},
    ];
    await web.insertCSS(`
      body::before {
        content: '';
        position: fixed;
        inset: 0;
        z-index: -1;
        pointer-events: none;
        background:
          radial-gradient(ellipse 125% 54% at 105% 110%, #3d625b 26%, #67897a 75%, transparent 75.5%),
          radial-gradient(ellipse 135% 52% at -23% 97%, #789487 44%, #a0b3a3 85%, transparent 85.6%),
          radial-gradient(ellipse 105% 53% at 109% 89%, #adc3b7 37%, #d5ddc8 83%, transparent 83.8%),
          radial-gradient(ellipse at 21% 5%, #f3e5bd 0%, transparent 50%),
          linear-gradient(135deg, #c4d4c8, #a8bfc1 83%);
      }
    `);
    mouse('mouseMove', width / 2, height - 12);
    send(samples, { ctrlPlacement: {side:'float',x:.96}, ctrlY:35, usage });
    await wait(650);
    const image = await web.capturePage(undefined, { stayHidden: true, stayAwake: true });
    assert.ok(!image.isEmpty(), 'real renderer screenshot should contain pixels');
    fs.writeFileSync(process.env.CC_NOTIFY_CARDS_SCREENSHOT, image.toPNG());
  }
  assert.deepEqual(errors, [], 'renderer console errors');
  win.destroy();
}

app.whenReady().then(run).then(() => {
  console.log('Electron placement, completion, and permission checks passed');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
