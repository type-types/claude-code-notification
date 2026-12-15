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

test('working state changes immediately without waiting for a follow-up event', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let card;
  sessions.dock.send = state => { card = state.cards[0]; };
  const emit = type => sessions.handleEvent({ agent: 'claude', cwd: '/work/example', session_id: 'test', type });
  emit('session_start');
  assert.equal(card.working, false);
  emit('user_prompt_submit');
  assert.equal(card.working, true);
  emit('turn_aborted');
  assert.equal(card.working, false);
  emit('pre_tool_use');
  assert.equal(card.working, true);
});

test('hiding idle, working or completed cards silences their turn and preserves session tracking', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let state;
  sessions.dock.send = value => { state = value; };
  const alerts = [];
  sessions.on('alert', kind => alerts.push(kind));
  const cwd = '/work/shared';
  const event = (id, type, extra = {}) => sessions.handleEvent({ agent: 'claude', cwd, session_id: id, type, ...extra });
  event('other', 'session_start');
  for (const stage of ['idle', 'working', 'done']) {
    event(stage, 'session_start', { session_title: stage });
    if (stage !== 'idle') event(stage, 'user_prompt_submit');
    if (stage === 'done') event(stage, 'stop');
    const s = sessions.byId.get('claude:' + stage);
    const started = s.turnStart;
    const stopped = s.stopped;
    const count = alerts.length;
    sessions.hideCard(s);
    assert.equal(s.turnStart, started);
    assert.equal(s.stopped, stopped);
    assert.equal(sessions.pendingCount(), 0);
    assert.ok(!state.cards.some(c => c.key === s.key));
    event(stage, 'session_start');
    sessions.syncScanned([{ agent: 'claude', cwd }, { agent: 'claude', cwd }]);
    sessions.refresh();
    event(stage, 'pre_tool_use', { tool_name: 'Read' });
    event(stage, 'notification', { notification_type: 'idle_prompt' });
    event(stage, 'post_tool_use', { tool_name: 'Read' });
    event(stage, 'stop');
    sessions.remind();
    assert.equal(sessions.byId.get('claude:' + stage), s);
    assert.deepEqual(state.cards.map(c => c.name), ['shared']);
    assert.equal(sessions.alertTarget(), null);
    assert.equal(alerts.length, count);
    event(stage, 'user_prompt_submit');
    const shown = state.cards.find(c => c.key === s.key);
    assert.equal(shown.working, true);
    assert.equal(shown.threadTitle, stage);
    event(stage, 'session_end');
  }
});

test('a different actionable request resurfaces a hidden card and duplicate requests stay quiet', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let cards = [];
  sessions.dock.send = state => { cards = state.cards; };
  const alerts = [];
  sessions.on('alert', kind => alerts.push(kind));
  const event = (type, extra = {}) => sessions.handleEvent({
    type, agent: 'claude', cwd: '/work/one', session_id: 'one', ...extra,
  });
  const ask = id => event('permission_request', { tool_name: 'Read', tool_input: { file_path: 'x' }, tool_use_id: id });
  const question = message => event('notification', { notification_type: 'elicitation_dialog', message });
  event('session_start');
  const s = sessions.byId.get('claude:one');
  sessions.hideCard(s);
  ask('one');
  assert.equal(cards[0].kind, 'permission');
  sessions.hideCard(s);
  ask('one');
  event('notification', { notification_type: 'permission_prompt' });
  sessions.remind();
  assert.deepEqual(cards, []);
  assert.equal(sessions.pendingCount(), 0);
  ask('two');
  assert.equal(cards[0].kind, 'permission');
  sessions.hideCard(s);
  question('선택지를 확인해 주세요');
  assert.equal(cards[0].kind, 'input');
  sessions.hideCard(s);
  question('선택지를 확인해 주세요');
  assert.deepEqual(cards, []);
  question('다시 시도할까요?');
  assert.equal(cards[0].kind, 'input');
  assert.deepEqual(alerts, ['permission', 'permission', 'input', 'input']);
});

test('an old Codex rollout start or restored completion keeps a hidden card quiet', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let cards;
  sessions.dock.send = state => { cards = state.cards; };
  const data = { agent: 'codex', cwd: '/work/codex', session_id: 'one', desktop: true };
  sessions.handleEvent({ ...data, type: 'user_prompt_submit' });
  const s = sessions.byId.get('codex:one');
  sessions.hideCard(s);
  sessions.handleEvent({ ...data, type: 'user_prompt_submit', event_source: 'rollout',
    turn_started_at: Math.floor(s.turnStart / 1000) * 1000 });
  sessions.handleEvent({ ...data, type: 'stop' });
  sessions.restoreDone('one', Date.now() - 1000, 500);
  assert.equal(sessions.pendingCount(), 0);
  assert.deepEqual(cards, []);
  sessions.handleEvent({ ...data, type: 'user_prompt_submit', event_source: 'rollout',
    turn_started_at: s.hiddenAt + 1000 });
  assert.equal(cards[0].working, true);
});

test('Claude title metadata follows the matching card across renames and out-of-order hooks', (t) => {
  const sessions = createSessions();
  t.after(() => clearInterval(sessions.staleTimer));
  let state;
  sessions.dock.send = value => { state = value; };
  const cwd = '/work/project';
  const start = (agent, id, extra = {}) => sessions.handleEvent({
    type: 'session_start', agent, cwd, session_id: id, ...extra,
  });
  const status = (id, name) => sessions.updateClaudeTitle({
    type: 'statusline', agent: 'claude', session_id: id, session_name: name,
  });
  const card = id => state.cards.find(c => c.key === sessions.byId.get('claude:' + id).key);

  status('one', '초기 자동 제목');
  assert.equal(sessions.map.size, 0, 'a title alone does not open a session');
  start('codex', 'one');
  assert.equal(state.cards[0].threadTitle, '', 'shared raw ids cannot cross providers');
  start('claude', 'one');
  assert.equal(card('one').threadTitle, '초기 자동 제목');
  const key = card('one').key;
  start('claude', 'two', { session_title: '사용자 지정 제목' });
  assert.equal(card('two').threadTitle, '사용자 지정 제목');
  status('two', undefined);
  const session = sessions.byId.get('claude:one');
  session.lastEvent = 123;
  status('one', '리뷰\n준비');
  assert.equal(card('one').key, key);
  assert.equal(card('one').threadTitle, '리뷰 준비');
  assert.equal(session.lastEvent, 123, 'title changes do not refresh activity time');
  assert.equal(card('two').threadTitle, '사용자 지정 제목');
  sessions.handleEvent({ type: 'user_prompt_submit', cwd, session_id: 'two', session_title: '새 이름' });
  assert.equal(card('two').threadTitle, '새 이름');
  start('claude', 'three', { prompt: 'private text', title: 'notification title', session_title: {} });
  assert.equal(card('three').threadTitle, '');
  assert.equal(card('three').name, 'project');
  status('ended', '이전 이름');
  sessions.handleEvent({ type: 'session_end', cwd, session_id: 'ended' });
  start('claude', 'ended');
  assert.equal(card('ended').threadTitle, '');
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
