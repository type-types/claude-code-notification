const test = require('node:test');
const assert = require('node:assert/strict');
const Sessions = require('../src/main/sessions');
const { sessionIdKey } = require('../src/main/sessions');

class Config {
  constructor() {
    this.values = { cardY: {}, opacity: 1 };
  }
  get(key) {
    return this.values[key];
  }
  set(key, value) {
    this.values[key] = value;
  }
}

function createSessions() {
  const dock = { send() {} };
  return new Sessions(new Config(), dock);
}

test('panel and session positions persist independently with validated coordinates', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  const { key } = sessions.ensure('claude', '/work/p', 'a');
  let state;
  sessions.dock.send = value => { state = value; };
  sessions.setPlacement(key, 'float', 0.47);
  sessions.setPlacement('__ctrl', 'left', 0);
  sessions.setPlacement(key, 'float', NaN);
  sessions.setPlacement(key, 'bottom', 0);
  sessions.setPlacement('missing', 'left', 0);
  sessions.setOpacity(0.62);
  sessions.refresh();
  assert.deepEqual(state.cards[0].placement, { side: 'float', x: 0.47 });
  assert.deepEqual(state.ctrlPlacement, { side: 'left' });
  assert.equal(state.opacity, 0.62);
  sessions.setPlacement(key, 'right', 1);
  sessions.setPlacement('__ctrl', 'float', 5);
  assert.deepEqual(sessions.cfg.get('placements'), { __ctrl: { side: 'float', x: 1 } });
});

test('a failed Claude lookup preserves the other usage values until recovery', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let state;
  sessions.dock.send = value => { state = value; };
  const limits = [{ key: 'codex:primary', percent: 21 }];
  sessions.setUsage(limits, 'login');
  assert.equal(state.usageError, 'login');
  assert.deepEqual(state.usage, limits);
  sessions.setUsage(limits);
  assert.equal(state.usageError, '');
});

test('same-directory Codex hook sessions keep independent cards and lifecycle', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  const cwd = '/work/project';
  sessions.handleEvent({ type: 'session_start', agent: 'codex', cwd, session_id: 'one' });
  sessions.handleEvent({ type: 'session_start', agent: 'codex', cwd, session_id: 'two' });

  assert.equal(sessions.map.size, 2);
  assert.notEqual(
    sessions.byId.get(sessionIdKey('codex', 'one')).key,
    sessions.byId.get(sessionIdKey('codex', 'two')).key
  );

  sessions.handleEvent({ type: 'stop', agent: 'codex', cwd, session_id: 'two' });
  assert.equal(sessions.byId.get(sessionIdKey('codex', 'two')).alert.kind, 'done');
  assert.equal(sessions.byId.get(sessionIdKey('codex', 'one')).alert, null);

  sessions.handleEvent({ type: 'session_end', agent: 'codex', cwd, session_id: 'unknown' });
  assert.equal(sessions.map.size, 2, 'an unknown session end cannot remove another conversation');

  sessions.handleEvent({ type: 'session_end', agent: 'codex', cwd, session_id: 'one' });
  assert.equal(sessions.map.size, 1);
  assert.equal(sessions.byId.has(sessionIdKey('codex', 'one')), false);
  assert.equal(sessions.byId.has(sessionIdKey('codex', 'two')), true);
});

test('first hook session adopts an existing scan-only card', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  const cwd = '/work/project';
  sessions.syncScanned([{ agent: 'codex', cwd }]);
  const scannedKey = [...sessions.map.keys()][0];

  sessions.handleEvent({ type: 'session_start', agent: 'codex', cwd, session_id: 'hooked' });

  assert.equal(sessions.map.size, 1);
  assert.equal(sessions.byId.get(sessionIdKey('codex', 'hooked')).key, scannedKey);
});

test('cards beyond the running process count for a folder are removed after three scans', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  const cwd = '/work/project';
  sessions.handleEvent({ type: 'session_start', agent: 'claude', cwd, session_id: 'old' });
  const old = sessions.byId.get(sessionIdKey('claude', 'old'));
  old.lastEvent -= 60 * 1000;
  sessions.handleEvent({ type: 'session_start', agent: 'claude', cwd, session_id: 'new' });
  assert.equal(sessions.map.size, 2, 'restart in the same folder makes a second card');

  // 프로세스 2개면 둘 다 유지
  sessions.syncScanned([{ agent: 'claude', cwd }, { agent: 'claude', cwd }]);
  sessions.syncScanned([{ agent: 'claude', cwd }, { agent: 'claude', cwd }]);
  sessions.syncScanned([{ agent: 'claude', cwd }, { agent: 'claude', cwd }]);
  assert.equal(sessions.map.size, 2);

  // 프로세스 1개면 이벤트가 오래된 카드가 정리된다
  for (let i = 0; i < 3; i++) sessions.syncScanned([{ agent: 'claude', cwd }]);
  assert.equal(sessions.map.size, 1);
  assert.equal([...sessions.map.values()][0].sessionId, 'new');

  // 다른 폴더의 hook 전용 카드(스캔에 안 잡힘)는 건드리지 않는다
  sessions.handleEvent({ type: 'session_start', agent: 'claude', cwd: '/elsewhere', session_id: 'x' });
  for (let i = 0; i < 3; i++) sessions.syncScanned([{ agent: 'claude', cwd }]);
  assert.equal(sessions.map.size, 2);
});

test('NFD path from process scan and NFC path from hooks share one card', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  const nfc = '/work/노놀'.normalize('NFC');
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  sessions.syncScanned([{ agent: 'claude', cwd: nfd }]);
  sessions.handleEvent({ type: 'session_start', agent: 'claude', cwd: nfc, session_id: 'one' });
  assert.equal(sessions.map.size, 1);
  assert.equal([...sessions.map.values()][0].cwd, nfc);
  sessions.handleEvent({ type: 'stop', agent: 'claude', cwd: nfd, session_id: 'one' });
  assert.equal(sessions.map.size, 1);
});

test('Claude and Codex may reuse the same raw session id', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  sessions.handleEvent({ type: 'session_start', agent: 'claude', cwd: '/work/claude', session_id: 'shared' });
  sessions.handleEvent({ type: 'session_start', agent: 'codex', cwd: '/work/codex', session_id: 'shared' });

  sessions.handleEvent({ type: 'session_end', agent: 'claude', cwd: '/work/claude', session_id: 'shared' });

  assert.equal([...sessions.map.values()].some((s) => s.agent === 'claude'), false);
  assert.equal([...sessions.map.values()].some((s) => s.agent === 'codex'), true);
});

test('control panel position is stored and sent to the dock', (t) => {
  const sent = [];
  const cfg = new Config();
  const sessions = new Sessions(cfg, { send: (state) => sent.push(state) });
  t.after(() => clearInterval(sessions.staleTimer));

  sessions.refresh();
  assert.equal(sent.at(-1).ctrlY, 14, 'default panel position when nothing is saved');

  sessions.setCtrlY(213.6);
  assert.equal(cfg.get('ctrlY'), 214, 'position is rounded and saved');
  sessions.setCtrlY('oops');
  sessions.setCtrlY(-40);
  assert.equal(cfg.get('ctrlY'), 0, 'invalid values are ignored and negatives clamp to 0');

  sessions.refresh();
  assert.equal(sent.at(-1).ctrlY, 0, 'saved position rides along with every refresh');
});
