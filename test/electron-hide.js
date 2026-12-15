const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const src = process.env.CC_NOTIFY_RENDERER_ROOT || path.join(__dirname, '../src');
const Sessions = require(path.join(src, 'main/sessions'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notify-hide-'));
app.setPath('userData', profile);
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));

async function run() {
  const win = new BrowserWindow({
    frame: false, show: false, focusable: false, width: 820, height: 650,
    webPreferences: { backgroundThrottling: false, preload: path.join(src, 'preload/dock.js') },
  });
  const web = win.webContents;
  const cfg = new Map([['cardY', { '/work/review': 310, 'codex:/work/review': 420 }]]);
  const sessions = new Sessions(cfg, { send: state => web.send('state', state) });
  const actions = [];
  ipcMain.on('dismiss', (event, key) => {
    assert.equal(event.sender, web);
    actions.push(key);
    sessions.hideCard(sessions.map.get(key));
  });
  for (const channel of ['focus', 'widget-menu', 'set-placement']) {
    ipcMain.on(channel, () => actions.push(channel));
  }
  const inspect = code => web.executeJavaScript(code);
  const mouse = (type, x, y) => web.sendInputEvent({
    type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1,
  });
  const emit = (agent, type) => sessions.handleEvent({agent, type, session_id:agent, cwd:'/work/review'});
  await win.loadFile(path.join(src,'renderer/dock/dock.html'));
  emit('codex', 'user_prompt_submit');
  emit('claude', 'session_start');
  for (const s of sessions.map.values()) sessions.setTitle(s.key, '작업 요청과 결과 확인을 위한 긴 세션 제목');
  await wait(350);
  const radii = await inspect("[...document.querySelectorAll('.card')].map(c => getComputedStyle(c).borderRadius)");
  assert.equal(radii.length, 2);
  assert.equal(radii[0], radii[1], 'both services have the same outline');
  const codex = sessions.byId.get('codex:codex');
  const claude = sessions.byId.get('claude:claude');
  async function hide(session, state) {
    const selector = '.card[data-key="' + session.key + '"].' + state;
    const get = expr => inspect('((el) => ' + expr + ')(document.querySelector(' + JSON.stringify(selector) + '))');
    await wait(340);
    const box = await get('el.getBoundingClientRect().toJSON()');
    mouse('mouseMove', (Math.max(0,box.left) + Math.min(820,box.right))/2, box.top+20);
    await wait(440);
    const x = await get("el.querySelector('.x').getBoundingClientRect().toJSON()");
    const title = await get("el.querySelector('.name').getBoundingClientRect().toJSON()");
    assert.ok(x.left >= title.right && x.right <= 820, 'hide control clears the title ' + JSON.stringify({ box, x, title }));
    assert.equal(await get("getComputedStyle(el.querySelector('.x')).opacity"), '1');
    for (const type of ['mouseMove','mouseDown','mouseUp']) mouse(type, x.left+9, x.top+9);
    await wait(120);
    assert.deepEqual(actions.splice(0), [session.key], 'hiding does not focus, move or terminate the task');
    assert.equal(sessions.map.get(session.key), session, 'the same session remains tracked');
    mouse('mouseMove', 360, 30);
    assert.equal(await inspect("document.querySelectorAll('.card').length"), 1);
  }
  await hide(codex, 'working');
  assert.ok(codex.turnStart);
  emit('codex', 'post_tool_use');
  emit('codex', 'stop');
  await wait(80);
  assert.equal(await inspect("document.querySelectorAll('.card').length"), 1);
  emit('codex', 'user_prompt_submit');
  await wait(100);
  assert.equal(await inspect("document.querySelectorAll('.card.codex.working').length"), 1);
  sessions.setPlacement(claude.key, 'left', 0);
  sessions.refresh();
  await hide(claude, 'waiting');
  emit('claude', 'user_prompt_submit');
  sessions.setPlacement(codex.key, 'float', .5);
  emit('codex', 'stop');
  await hide(codex, 'done');
  clearInterval(sessions.staleTimer);
  win.destroy();
  console.log('Electron card hiding, task continuity, next prompt, click isolation and common shape passed');
}

app.whenReady().then(run).then(() => app.quit()).catch(error => {
  console.error(error);
  app.exit(1);
});
