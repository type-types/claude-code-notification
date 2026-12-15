const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const width = 980;
const height = 780;
const rendererRoot = process.env.CC_NOTIFY_RENDERER_ROOT || path.join(__dirname, '../src');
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
    webPreferences: { backgroundThrottling: false, preload: path.join(rendererRoot, 'preload/dock.js') },
  });
  const web = win.webContents;
  const errors = [];
  web.on('console-message', (_event, level, message) => {
    if (level >= 3) errors.push(message);
  });
  await win.loadFile(path.join(rendererRoot, 'renderer/dock/dock.html'));
  const send = (cards, extra = {}) => web.send('state', { cards, ctrlY: 14, opacity: 1, usage: null, usagePulse: 0, ...extra });
  const evaluate = (script) => web.executeJavaScript(script).catch(error => {
    throw new Error('Renderer assertion failed: ' + script, { cause:error });
  });
  const matches = (selector) => evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  const rect = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect().toJSON()');
  const card = (key) => '.card[data-key="' + key + '"]';
  let held = false;
  const mouse = (type, x, y) => {
    const event = { type, x: Math.round(x), y: Math.round(y) };
    if (type === 'mouseMove' && held) event.modifiers = ['leftButtonDown'];
    if (type !== 'mouseMove') Object.assign(event, { button: 'left', clickCount: 1 });
    web.sendInputEvent(event);
    if (type !== 'mouseMove') held = type === 'mouseDown';
  };
  async function hit(selector, offsetY) {
    const r = await rect(selector);
    const left = Math.max(0, r.left), right = Math.min(width, r.right);
    assert.ok(right - left >= 2, selector + ' must have a visible hit area');
    return { x: (left + right) / 2, y: r.top + (offsetY ?? r.height / 2) };
  }
  async function drag(from, dx, dy, fast = false, beforeRelease) {
    mouse('mouseMove', from.x, from.y);
    await wait(20);
    mouse('mouseDown', from.x, from.y);
    const steps = fast ? 4 : 12;
    for (let i = 1; i <= steps; i++) {
      await wait(fast ? 7 : 55);
      mouse('mouseMove', from.x + dx * i / steps, from.y + dy * i / steps);
    }
    if (!fast) await wait(95);
    if (beforeRelease) await beforeRelease();
    mouse('mouseUp', from.x + dx, from.y + dy);
    await wait(50);
    mouse('mouseMove', width / 2, height - 12);
    await wait(490);
  }
  function saved(key, side) {
    const entry = placements.filter(p => p.key === key).at(-1);
    assert.equal(entry?.side, side, 'saved side for ' + key + ', got ' + JSON.stringify(entry));
    assert.ok(Number.isFinite(entry.x) && entry.x >= 0 && entry.x <= 1, 'saved normalized horizontal position');
    return entry;
  }
  function radii(selector) {
    return evaluate(`(() => {
      const s = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
      return [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomLeftRadius, s.borderBottomRightRadius].map(parseFloat);
    })()`);
  }
  async function symmetric(selector) {
    await until(async () => {
      const values = await radii(selector);
      return Math.max(...values) - Math.min(...values) < 0.5 && values.every(v => v > 0);
    }, 'all four corners become equally round on ' + selector);
  }
  async function edgeShape(selector, side, attribute = 'data-side') {
    const target = selector + '[' + attribute + '="' + side + '"]';
    await until(async () => {
      if (!await matches(target)) return false;
      const [tl,tr,bl,br] = await radii(target);
      return Math.abs(tl-bl) < 0.5 && Math.abs(tr-br) < 0.5 && (side === 'left' ? tr > tl + 2 : tl > tr + 2);
    }, 'the rounded tip faces into the screen for ' + target);
  }
  async function checkBrand(selector, label) {
    const read = () => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const shown = node => {
        if (!node || !node.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false;
        const r = node.getBoundingClientRect();
        return Math.min(r.right, innerWidth) - Math.max(r.left, 0) >= 3 && r.height >= 3;
      };
      const service = el.querySelector('.service');
      return {logo:shown(el.querySelector('.brand-logo svg')), label:shown(service) ? service.textContent.trim() : ''};
    })()`);
    await until(async () => {
      const result = await read();
      return result.logo && result.label === label;
    }, 'a visible logo and service name for ' + label + ' on ' + selector);
  }
  async function checkTitle(selector, title, folder) {
    const text = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return ['.name','.thread-title'].map(s => el.querySelector(s).textContent.trim());
    })()`);
    assert.deepEqual(text, [title, folder]);
  }
  async function checkSummary(selector, sample) {
    const lines = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(selector)});
      const bounds = card.getBoundingClientRect();
      return ['.msg','.desc'].map(s => {
        const el = card.querySelector(s);
        const r = el.getBoundingClientRect();
        return {text:el.textContent, y:r.top, height:r.height, width:Math.min(bounds.right,r.right)-Math.max(bounds.left,r.left), line:parseFloat(getComputedStyle(el).lineHeight)};
      });
    })()`);
    assert.deepEqual(lines.map(line => line.text), [sample.message, sample.desc]);
    for (const {height, line, width} of lines) {
      assert.ok(height > 6 && height <= line + 1, 'each summary occupies one visible line, got height ' + height + ' and line height ' + line);
      assert.ok(width > 12, 'both the message and description remain inside the card, got widths ' + lines.map(l => l.width));
    }
    assert.ok(Math.abs(lines[0].y - lines[1].y) < 3, 'message and description share one row');
  }

  const moving = fixture('codex:placement-review', '검색 결과 정렬', 170);
  const fixed = fixture('claude-fixture', '메뉴 키보드 이동', 540);
  const movingCard = card(moving.key);
  send([moving, fixed]);
  await until(() => matches(movingCard + '.working'), 'working session was rendered');
  assert.ok(await matches('#op'), 'opacity control is available');
  await wait(430);
  await checkTitle(movingCard, moving.threadTitle, moving.name);
  await edgeShape(movingCard, 'right');
  const reduce = await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches");
  await evaluate(`(() => {
    window.placementMotion = [];
    const el = document.querySelector(${JSON.stringify(movingCard)});
    el.addEventListener('transitionrun', e => {
      if (e.target === el && /radius/.test(e.propertyName)) window.placementMotion.push(e.propertyName);
    });
  })()`);
  await drag(await hit(movingCard), -380, 8, false, () => symmetric(movingCard + '.free-drag'));
  saved(moving.key, 'float');
  await symmetric(movingCard);
  await checkBrand(movingCard, 'Codex');
  const testClaude = async () => {
    const folded = await hit(card(fixed.key));
    mouse('mouseMove', folded.x, folded.y);
    await wait(340);
    await checkBrand(card(fixed.key), 'Claude Code');
    mouse('mouseMove', width / 2, height - 12);
  };
  await testClaude();
  let r = await rect(movingCard);
  assert.ok(r.left > 0 && r.right < width, 'floating card stays entirely on screen');
  await drag(await hit('#toggle'), -335, 35);
  saved('__ctrl', 'float');
  r = await rect('#ctrl');
  assert.ok(r.left >= 0 && r.right <= width, 'floating main panel is on screen');

  await drag(await hit(movingCard), -90, 3, true);
  saved(moving.key, 'left');
  await edgeShape(movingCard, 'left');
  r = await rect(movingCard);
  assert.ok(r.left < 0 && r.right >= 12 && r.right < 64, 'left dock exposes a clickable strip');
  // Opening the left tab must keep its upper grab point clear of the close button.
  await drag(await hit(movingCard, 16), 310, 12, false, () => symmetric(movingCard + '.free-drag'));
  saved(moving.key, 'float');
  await symmetric(movingCard);
  const free = movingCard + '.free-drag';
  const from = await hit(movingCard);
  await drag(from, 45, 0, false, async () => {
    for (const [side, edge] of [['left', 26], ['right', width - 26]]) {
      mouse('mouseMove', edge, from.y);
      await edgeShape(free, side, 'data-near');
      mouse('mouseMove', from.x + 45, from.y);
      await until(() => matches(free + ':not([data-near="left"]):not([data-near="right"])'), 'leaving the edge clears its preview');
      await symmetric(free);
    }
    await wait(100);
  });
  saved(moving.key, 'float');
  await drag(await hit(movingCard), 100, 1, true);
  saved(moving.key, 'right');
  await edgeShape(movingCard, 'right');
  if (!reduce) assert.ok(await evaluate('window.placementMotion.length > 0'), 'corner morphs produce a radius transition');
  r = await rect(movingCard);
  assert.ok(r.right > width && width-r.left >= 12 && width-r.left < 64, 'right dock exposes a clickable strip');
  savedY.length = 0;
  await drag(await hit(movingCard), 0, 75);
  saved(moving.key, 'right');
  assert.ok((await rect(movingCard)).top > r.top + 50, 'a vertical edge drag still changes height');
  assert.ok(savedY.some(ys => Number.isFinite(ys[moving.key])), 'vertical position persisted');
  for (const [origin, destination, direction] of [['right','left',-1], ['left','right',1]]) {
    await edgeShape(movingCard, origin);
    const tab = await hit(movingCard);
    mouse('mouseMove', tab.x, tab.y);
    await wait(340);
    const expanded = await hit(movingCard);
    assert.ok(expanded.x > 32 && expanded.x < width - 32, 'grabbing from inside an expanded dock card');
    await drag(expanded, direction * 238, 3, true);
    saved(moving.key, 'float');
    await drag(await hit(movingCard), direction * 110, 2, true);
    saved(moving.key, destination);
  }
  for (const [direction, destination] of [[-1,'left'], [1,'right']]) {
    await drag(await hit(movingCard), direction * 275, 4, true);
    saved(moving.key, destination);
  }
  assert.deepEqual(focus, [], 'drag gestures never open a session');
  assert.deepEqual(dismissed, []);

  const doneItem = fixture('codex:done-preview', '검색 화면 회귀 테스트', 230, {
    alert: true, working: false, kind: 'done', bump: 'complete:0', alertTs: Date.now(), message: '작업 완료',
    desc: '소요 42초', placement: {side:'right',x:1},
  });
  const permissionItem = fixture('claude-permission', '키보드 탐색 검증', 500, {
    alert: true, working: false, kind: 'permission', bump: 'approval:0', alertTs: Date.now(), message: '승인이 필요합니다.',
  });
  const doneCard = card(doneItem.key), permissionCard = card(permissionItem.key);
  const open = doneCard + '.alert.done.out';
  const refresh = () => send([doneItem,permissionItem]);
  send([{ ...doneItem, alertTs: Date.now() - 60000, bump: 'prior:0' }]);
  await until(() => matches(doneCard + '.folded-done:not(.out)'), 'unread badges survive restart without replaying a preview', 800);
  doneItem.alertTs = Date.now();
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
  await wait(350);
  const fullDone = await rect(doneCard);
  await checkBrand(doneCard, 'Codex');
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

  mouse('mouseMove', width / 2, height - 12);
  await wait(360);
  const collapsed = await hit(doneCard);
  mouse('mouseMove', collapsed.x, collapsed.y);
  await until(() => matches(open), 'a completed tab can be pulled out from its preview');
  await wait(300);
  await drag(await hit(doneCard), -345, 25);
  const donePlacement = saved(doneItem.key, 'float');
  assert.deepEqual(focus, [doneItem.key], 'pulling out a completion has no extra focus action');
  const original = await rect(doneCard);
  assert.ok(original.left > 0 && original.right < width);
  assert.ok(original.width >= fullDone.width - 4 && original.height >= fullDone.height - 4, 'pulling out the completion preserves its full size');
  await checkSummary(doneCard, doneItem);
  const changed = {
    ...doneItem, y:original.top, placement:{side:'float',x:donePlacement.x},
    threadTitle:'정렬 결과 최종 확인', bump:'next:0', alertTs:Date.now(),
    message:'최신순과 이름순으로 정렬한 검색 결과를 모두 확인했습니다. 다음 요청을 진행하실 수 있습니다.',
    desc:'키보드 탐색과 모바일에서 같은 순서로 표시됩니다.',
  };
  const claudeDone = {
    ...fixed, working:false, alert:true, kind:'done', bump:'claude:0', alertTs:Date.now(), message:'문구 확인 완료',
    desc:'내비게이션 메뉴를 점검했습니다.', threadTitle:'', placement:{side:'float',x:.08},
  };
  send([changed,claudeDone]);
  await until(() => matches(card(fixed.key) + '.done'), 'a completed Claude Code session is shown');
  await checkTitle(doneCard, changed.threadTitle, changed.name);
  await checkTitle(card(fixed.key), claudeDone.name, '');
  await checkBrand(card(fixed.key), 'Claude Code');
  await wait(3300);
  assert.ok(await matches(doneCard + '.out[data-side="float"]:not(:hover)'), 'an untouched floating completion stays expanded');
  const settled = await rect(doneCard);
  assert.ok(Math.abs(settled.left-original.left) < 3 && Math.abs(settled.top-original.top) < 3, 'changing a session title keeps its position');
  assert.ok(settled.width >= original.width - 4 && settled.height >= original.height - 4, 'floating completion keeps its full size after the timer');
  await checkSummary(doneCard, changed);
  await checkBrand(doneCard, 'Codex');

  const weekly = { key:'codex:primary', agent:'codex', windowMinutes:10080, label:'주간',
    percent:17, asOf:Date.now(), resetsAt:new Date(Date.now() + 3600000).toISOString() };
  const stale = { key:'session', label:'세션', percent:0, asOf:Date.now(), expired:true };
  send([moving, permissionItem], { usage:[stale, weekly], usageError:'login' });
  await until(() => matches('.uHead button.problem'), 'login problem is visible');
  assert.match(await evaluate("document.querySelector('.uNotice').textContent"), /claude auth login/);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.uPct'), e => e.textContent)"), ['17%']);
  assert.ok(!(await evaluate("document.querySelector('#tPct').textContent")).includes('0%'));
  send([moving, permissionItem], { ctrlPlacement:{side:'float',x:.9}, usage:[{...stale, expired:false, source:'statusline'}, weekly], usageError:'login' });
  await until(() => matches('.uRow[data-brand="claude"]'), 'an actual zero is rendered');
  assert.ok(await matches('.uHead button.problem'), 'partial statusline data preserves the weekly lookup error');
  for (const brand of ['claude', 'codex']) {
    const logo = '#usage .uHead[data-brand="' + brand + '"] svg';
    assert.ok(await matches(logo), 'usage shows an SVG logo for ' + brand);
    const bounds = await rect(logo);
    assert.ok(bounds.width >= 8 && bounds.height >= 8 && bounds.right <= width, brand + ' usage logo is visible');
  }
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
      fixture('claude-design', '메뉴 키보드 이동', 440, { name:'디자인 가이드', placement:{side:'left',x:0}, front:true }),
      fixture('codex:sample-review', '주문 내역 필터 정리', 388, { name:'결제 화면', placement:{side:'right',x:1}, front:true }),
      { ...doneItem, key:'codex:sample-done', y:265, name:'검색 화면', threadTitle:'검색 결과 정렬 검증', placement:{side:'float',x:.43}, bump:'sample:0', alertTs:Date.now() },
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
