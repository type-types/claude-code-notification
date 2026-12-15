const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const source = process.env.CC_NOTIFY_RENDERER_ROOT || path.join(__dirname, '../src');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-glass-'));
app.setPath('userData', profile);
app.on('quit', () => fs.rmSync(profile, {recursive:true, force:true}));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, description) {
  const deadline = Date.now() + 3000;
  do {
    if (await check()) return;
    await wait(20);
  } while (Date.now() < deadline);
  assert.fail(description);
}

async function run() {
  const win = new BrowserWindow({
    width:900, height:680, frame:false, show:false, focusable:false, useContentSize:true,
    webPreferences:{backgroundThrottling:false, preload:path.join(source, 'preload/dock.js')},
  });
  const web = win.webContents;
  const received = [];
  ipcMain.on('sync-glass', (event, rects) => {
    if (event.sender === web) received.push(rects);
  });
  const latest = () => received.at(-1) || [];
  const js = script => web.executeJavaScript(script);
  const media = async (transparency, motion = 'no-preference') => {
    await web.debugger.sendCommand('Emulation.setEmulatedMedia', { features:[
      {name:'prefers-reduced-transparency', value:transparency},
      {name:'prefers-reduced-motion', value:motion},
      {name:'prefers-contrast', value:'no-preference'},
    ] });
  };
  const item = (name, y, side) => ({
    key:name, name:'Glass sample', cwd:'/example', threadTitle:'Sample', agent:'codex', y,
    kind:'', bump:'', alert:false, front:false, working:true, placement:{side,x:0.5},
  });
  const left = item('glass-left', 200, 'left');
  const right = item('glass-right', 375, 'right');
  const send = cards => web.send('state', {cards, ctrlY:18, opacity:.68, usagePulse:0});
  const leftCard = '.card[data-key="glass-left"]';
  const leftElement = 'document.querySelector(' + JSON.stringify(leftCard) + ')';
  const isMoving = () => js(leftElement + '.classList.contains("glass-moving")');
  const workingEffects = selector => js(`document.querySelector(${JSON.stringify(selector)}).getAnimations({subtree:true})
    .map(a=>a.animationName).filter(name=>['wash','swell','glimmer','pigment','drift'].includes(name)).sort()`);
  const native = () => js('document.documentElement.classList.contains("native-glass")');
  async function masksMatch() {
    const expected = await js(`Array.from(document.querySelectorAll('#ctrl,.card'), el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const radius = parseFloat(el.dataset.side === 'left' ? s.borderTopRightRadius : s.borderTopLeftRadius);
      return [r.x,r.y,r.width,r.height,Math.min(radius,r.width/2,r.height/2),Number(s.opacity)];
    })`);
    return expected.length === latest().length && expected.every(e => latest().some(mask =>
      e.every((v,i) => Math.abs(v-mask[i]) < 0.1)));
  }

  await win.loadFile(path.join(source, 'renderer/dock/dock.html'));
  web.debugger.attach('1.3');
  await media('no-preference');
  send([left,right]);
  await until(() => js('document.querySelectorAll(".card").length === 2'), 'sessions render before a native host is ready');
  assert.equal(await native(), false);
  assert.equal(received.length, 0);
  web.send('glass-enabled', true);
  await until(masksMatch, 'stationary masks match the real dock geometry and opacity');
  assert.equal(await native(), true);
  assert.ok(latest().some(([x]) => x < 0), 'left dock coordinates remain unclipped');
  assert.ok(latest().some(([x,,w]) => x+w > 900), 'right dock geometry remains unclipped');
  assert.deepEqual(await workingEffects(leftCard), ['drift','pigment'], 'transform fallback when native blending is unavailable');
  const dimensions = await js(`(async () => {
    const im = new Image();
    im.src = 'pigment.webp';
    await im.decode();
    return [im.naturalWidth,im.naturalHeight];
  })()`);
  assert.deepEqual(dimensions, [12*54,7*112], 'native motion has 84 tiles');
  web.send('glass-enabled', true, true);
  const paintWidths = () => latest().filter(r => r.length === 7).map(r => r[6]);
  await until(() => paintWidths().length === 2, 'native pigment attaches to both sides');
  assert.deepEqual(paintWidths(), [-28,28], 'native drawing covers only the visible edges');
  assert.deepEqual(await workingEffects(leftCard), [], 'the browser does not animate beneath native paint');
  await wait(220);
  const count = received.length;
  await wait(1100);
  assert.equal(received.length, count, 'the working paint produces no geometry traffic');
  await media('no-preference', 'reduce');
  await until(() => paintWidths().length === 0, 'reduced motion removes native paint layers');
  assert.deepEqual(await workingEffects(leftCard), [], 'reduced motion leaves a static tab');
  await media('no-preference');
  await until(() => paintWidths().length === 2, 'animation resumes with the system preference');
  await js(`Object.defineProperty(document, 'hidden', { value:true, configurable:true });
    document.dispatchEvent(new Event('visibilitychange'))`);
  await until(() => latest().length === 0, 'hidden windows immediately release compositor layers');
  await js("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => paintWidths().length === 2, 'visible tabs resume after the window returns');

  await js("const slider=document.querySelector('#op'); slider.value=44; slider.dispatchEvent(new Event('input', {bubbles:true}));");
  await until(() => latest().length === 3 && latest().every(mask => mask[5] === .44), 'global opacity reaches every native surface');

  const mouse = (type, x, y, held = false) => web.sendInputEvent({
    type, x, y, ...(type === 'mouseMove' ? {modifiers:held ? ['leftButtonDown'] : []} : {button:'left',clickCount:1}),
  });
  const startY = await js('Math.round(' + leftElement + '.getBoundingClientRect().top + 30)');
  mouse('mouseMove', 12, startY);
  await until(() => latest().length === 2, 'opening a tab removes only the moving mask');
  await until(masksMatch, 'expanded hover mask returns after the slide');
  assert.deepEqual(paintWidths(), [28], 'the open card detaches its native pigment');
  assert.deepEqual(await workingEffects(leftCard), ['glimmer','swell','swell','wash'], 'the open working card runs its wash, waves and rim');
  const expandedCount = received.length;
  await wait(280);
  assert.equal(received.length, expandedCount, 'the animated working surface needs no geometry updates');
  mouse('mouseDown', 36, startY);
  mouse('mouseMove', 128, startY+4, true);
  await until(async () => await isMoving() && latest().length === 2, 'dragging marks the moving card and preserves the other masks');
  const duringDrag = received.length;
  mouse('mouseMove', 310, startY+10, true);
  await wait(110);
  assert.equal(received.length, duringDrag, 'a moving card cannot send a trail of native masks');
  mouse('mouseUp', 310, startY+10);
  mouse('mouseMove', 460, 620);
  await until(async () => await js(leftElement + '.dataset.side === "float"') && await masksMatch(), 'released floating card returns to the native surface');
  assert.equal(await isMoving(), false);

  // Placement.fly uses the independent translate property during the drop.
  const start = await js('(() => {const r='+leftElement+'.getBoundingClientRect();return [Math.round(r.x+40),Math.round(r.y+30)]})()');
  mouse('mouseMove', ...start);
  mouse('mouseDown', ...start);
  for (let i=1; i<=4; i++) {
    await wait(8);
    mouse('mouseMove',start[0]+30*i,start[1],true);
  }
  mouse('mouseUp',start[0]+120,start[1]);
  mouse('mouseMove',460,620);
  await until(() => js(leftElement+'.matches("[data-side=right].glass-moving:not(.dragging)")'), 'the card uses the CSS surface during its release flight');
  await until(masksMatch, 'the native mask returns to the flight destination');

  win.setContentSize(960,720);
  await until(async () => await js('innerWidth === 960') && await masksMatch(), 'window resize updates docked edges');
  send([right]);
  await until(() => latest().length === 2, 'removing a session drops its native rectangle');
  const newCard = {...left,key:'glass-new',placement:{side:'float',x:.3}};
  send([right,newCard]);
  await until(async () => latest().length === 3 && await masksMatch(), 'a new session acquires its own native rectangle');
  const alertCard = {...right,working:false,alert:true,kind:'permission',bump:'permission:0',alertTs:Date.now(),message:'Approval requested'};
  send([alertCard,newCard]);
  const bouncing = 'document.querySelector(\'.card[data-key="glass-right"]\')';
  await until(async () => latest().length === 2 && await js(bouncing + '.classList.contains("glass-moving")'), 'the running alert bounce omits only its own mask');
  await until(() => js(bouncing + '.contains(document.elementFromPoint(850,410))'), 'the expanding alert reaches the hover target');
  mouse('mouseMove', 850, right.y + 35);
  await until(async () => await js(bouncing + '.getAnimations().some(a => a.animationName === "boing" && a.playState === "paused")') && await masksMatch(), 'a hovered alert regains its mask while the bounce is paused');
  mouse('mouseMove', 400, 630);
  await until(() => latest().length === 2, 'leaving a paused alert drops the mask while its bounce resumes');
  await media('no-preference', 'reduce');
  await until(masksMatch, 'reducing motion cancels the bounce and restores all stationary masks');
  assert.deepEqual(await workingEffects('.card[data-key="glass-new"]'), [], 'reduced motion stops the waves, wash and rim');
  await media('reduce');
  await until(async () => !await native() && latest().length === 0, 'reduced transparency clears the native mask');
  await media('no-preference', 'reduce');
  await until(async () => await native() && await masksMatch(), 'native glass resumes independently of reduced motion');
  web.send('glass-enabled', false);
  await until(async () => !await native() && latest().length === 0, 'native host deactivation clears its surface');
  const disabledCount = received.length;
  send([]);
  await wait(200);
  assert.equal(received.length, disabledCount, 'disabled renderer does not synchronize geometry');
  web.debugger.detach();
  win.destroy();
}

app.whenReady().then(run).then(() => {
  console.log('Electron glass geometry, motion and accessibility checks passed');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
