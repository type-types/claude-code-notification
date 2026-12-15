const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createHash } = require('crypto');

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notify-codexapp-'));
process.env.CODEX_HOME = tempHome;
const CodexRollouts = require('../src/main/codexapp');
const Sessions = require('../src/main/sessions');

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

const day = path.join(tempHome, 'sessions', '2026', '09', '23');
fs.mkdirSync(day, { recursive: true });

function rollout(name, originator, cwd, id, extra) {
  const file = path.join(day, 'rollout-2026-09-23T00-00-00-' + name + '.jsonl');
  const payload = Object.assign({ id, session_id: id, cwd, originator }, extra || {});
  const meta = { timestamp: '2026-09-23T00:00:00.000Z', type: 'session_meta', payload };
  fs.writeFileSync(file, JSON.stringify(meta) + '\n');
  return file;
}

function append(file, payload) {
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
}

test.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
test.beforeEach(() => {
  fs.rmSync(day, { recursive: true, force: true });
  fs.mkdirSync(day, { recursive: true });
  fs.rmSync(path.join(tempHome, 'state_5.sqlite'), { force: true });
});

test('desktop threads become cards from the rollout file, CLI threads are ignored', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const alerts = [];
  sessions.on('alert', (kind) => alerts.push(kind));
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });

  const desktop = rollout('desk', 'Codex Desktop', '/work/app-project', 'thread-1');
  rollout('cli', 'codex-tui', '/work/cli-project', 'thread-2');
  append(desktop, { type: 'task_started', turn_id: 't1', started_at: Math.floor(Date.now() / 1000) - 30 });

  await watcher.poll(true);
  assert.equal(sessions.map.size, 1, 'only the desktop thread has a card');
  const s = [...sessions.map.values()][0];
  assert.equal(s.agent, 'codex');
  assert.equal(s.cwd, '/work/app-project');
  assert.equal(s.desktop, true);
  assert.ok(s.turnStart > 0, 'in-progress turn restored as working');
  assert.equal(s.origin.bundleId, 'com.openai.codex');
  assert.deepEqual(alerts, [], 'initial scan is silent');

  append(desktop, { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' });
  await watcher.poll(false);
  assert.equal(s.alert && s.alert.kind, 'done');
  assert.deepEqual(alerts, ['done']);
  assert.match(s.alert.desc, /소요/);

  append(desktop, { type: 'task_started', turn_id: 't2', started_at: Math.floor(Date.now() / 1000) });
  await watcher.poll(false);
  assert.equal(s.alert, null, 'new turn resolves the done alert');
  assert.ok(s.turnStart > 0);

  append(desktop, { type: 'turn_aborted', turn_id: 't2' });
  await watcher.poll(false);
  assert.equal(s.turnStart, 0, 'aborted turn is no longer working');

  // 프로세스 스캔은 데스크톱 카드를 건드리지 않는다
  for (let i = 0; i < 4; i++) sessions.syncScanned([]);
  assert.equal(sessions.map.size, 1);

  // 기록이 사라지면(보관) 카드도 사라진다
  fs.rmSync(desktop);
  await watcher.poll(false);
  assert.equal(sessions.map.size, 0);
});

test('upgrade restores only the exact unread completion, without replaying alerts', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const alerts = [];
  sessions.on('alert', (kind) => alerts.push(kind));
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });
  const hashes = [];
  for (const id of ['done', 'busy', 'aborted', 'changed', 'read']) {
    const file = rollout(id, 'Codex Desktop', '/work/same', id);
    append(file, { type: 'task_complete', turn_id: 'first', duration_ms: 42000 });
    if (id !== 'read') hashes.push(createHash('sha256').update(id + ':first').digest('hex'));
    if (id === 'busy') append(file, { type: 'task_started', turn_id: 'second' });
    if (id === 'aborted') append(file, { type: 'turn_aborted', turn_id: 'second' });
    if (id === 'changed') append(file, { type: 'task_complete', turn_id: 'second' });
  }
  await watcher.start(hashes.join(','));
  assert.equal(sessions.pendingCount(), 1);
  const done = sessions.byId.get('codex:done');
  assert.equal(done.alert.kind, 'done');
  assert.equal(done.alert.desc, '소요 42초');
  assert.ok(sessions.byId.get('codex:busy').turnStart);
  done.alert.ts -= 60000;
  sessions.remind();
  assert.deepEqual(alerts, []);
  sessions.resolveAlert(done);
  await watcher.poll(false);
  assert.equal(sessions.pendingCount(), 0);
});

test('long output preserves the active tab and hidden turns stay hidden until the next prompt', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });
  const hidden = rollout('hidden', 'Codex Desktop', '/work/same', 'hidden');
  append(hidden, { type: 'task_complete', turn_id: 'first' });
  const active = rollout('active', 'Codex Desktop', '/work/same', 'active');
  append(active, { type: 'task_complete', turn_id: 'first' });
  append(active, { type: 'task_started', turn_id: 'second' });
  append(active, { type: 'tool_result', text: 'x'.repeat(620000) });
  const ids = ['hidden','active'].map(id => createHash('sha256').update(id + ':first').digest('hex'));
  await watcher.start('', ids.join(','));
  const current = sessions.byId.get('codex:active');
  const old = sessions.byId.get('codex:hidden');
  assert.ok(current.turnStart && !current.hiddenAt);
  assert.ok(old.hiddenAt && !old.alert);
  append(hidden, { type: 'task_started', turn_id: 'next' });
  await watcher.poll(false);
  assert.ok(!old.hiddenAt && old.turnStart);
  append(active, { type: 'task_complete', turn_id: 'second' });
  await watcher.poll(false);
  assert.equal(current.alert.kind, 'done');
});

test('an incomplete or long header can finish after discovery without replaying past events', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const alerts = [];
  sessions.on('alert', (kind) => alerts.push(kind));
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });

  const long = rollout('long', 'Codex Desktop', '/work/long', 'long', { padding: '한'.repeat(35000) });
  append(long, { type: 'task_complete' });
  const late = rollout('late', 'Codex Desktop', '/work/late', 'late');
  const metadata = fs.readFileSync(late, 'utf8').trimEnd();
  fs.truncateSync(late, 0);
  await watcher.poll(true);
  assert.ok(sessions.byId.has('codex:long'), 'restore sessions with a header larger than 64 KiB');
  assert.deepEqual(alerts, [], 'restoring previous completions is silent');
  assert.equal(sessions.byId.has('codex:late'), false);

  fs.appendFileSync(late, metadata);
  await watcher.poll(false);
  assert.equal(sessions.byId.has('codex:late'), false, 'wait for the metadata newline');
  fs.appendFileSync(late, '\n');
  append(late, { type: 'task_started' });
  append(late, { type: 'task_complete' });
  await watcher.poll(false);
  await watcher.poll(false);
  assert.ok(sessions.byId.has('codex:late'));
  assert.deepEqual(alerts, ['done'], 'a completion written after startup alerts exactly once');

  const live = rollout('live', 'Codex Desktop', '/work/live', 'live');
  const liveMeta = fs.readFileSync(live);
  fs.writeFileSync(live, liveMeta.subarray(0, 10));
  await watcher.poll(false);
  fs.appendFileSync(live, liveMeta.subarray(10));
  append(live, { type: 'task_started' });
  append(live, { type: 'task_complete' });
  await watcher.poll(false);
  assert.ok(sessions.byId.has('codex:live'));
  assert.deepEqual(alerts, ['done', 'done']);
});

test('polls skip unchanged incomplete headers and permanently exclude invalid or oversized headers', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });
  const reads = t.mock.method(watcher, 'readMeta');
  const pending = path.join(day, 'rollout-pending.jsonl');
  fs.writeFileSync(pending, '{');
  const oversized = path.join(day, 'rollout-large.jsonl');
  fs.writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024, 32));
  const invalid = path.join(day, 'rollout-malformed.jsonl');
  fs.writeFileSync(invalid, 'bad json\n');
  await watcher.poll(true);
  assert.equal(reads.mock.callCount(), 3);
  fs.appendFileSync(oversized, '\n');
  append(invalid, { type: 'task_started' });
  await watcher.poll(false);
  assert.equal(reads.mock.callCount(), 3);
  assert.equal(sessions.map.size, 0);
});

// codex 0.159 multi_agent v2 실측 (2026-10-01): 서브에이전트 스레드도 rollout 파일을
// 따로 쓰고 originator와 cwd가 부모와 같다. 카드와 완료 알림은 부모 스레드만 낸다
test('subagent threads of a desktop thread do not become cards or alerts', async (t) => {
  const sessions = new Sessions(new Config(), { send() {} });
  const alerts = [];
  sessions.on('alert', (kind) => alerts.push(kind));
  const watcher = new CodexRollouts(sessions);
  t.after(() => {
    clearInterval(sessions.staleTimer);
    watcher.stop();
  });

  const cwd = '/work/multi-agent';
  const parent = rollout('parent', 'codex_work_desktop', cwd, 'root-1', {
    source: 'vscode',
    thread_source: 'user',
  });
  await watcher.poll(true);
  assert.equal(sessions.map.size, 1);

  // 실측 형태: 세 표식이 모두 있고 session_id는 루트 스레드 id
  rollout('sub-a', 'codex_work_desktop', cwd, 'sub-a', {
    session_id: 'root-1',
    source: { subagent: { thread_spawn: { parent_thread_id: 'root-1', depth: 1, agent_path: '/root/review' } } },
    thread_source: 'subagent',
    parent_thread_id: 'root-1',
  });
  // 표식이 하나만 있는 변형도 서브에이전트로 본다
  const subB = rollout('sub-b', 'codex_work_desktop', cwd, 'sub-b', { thread_source: 'subagent' });
  rollout('sub-c', 'codex_work_desktop', cwd, 'sub-c', { parent_thread_id: 'root-1' });
  append(subB, { type: 'task_started', turn_id: 's1', started_at: Math.floor(Date.now() / 1000) });
  append(subB, { type: 'task_complete', turn_id: 's1', last_agent_message: 'done' });
  await watcher.poll(false);
  assert.equal(sessions.map.size, 1, 'subagent files add no cards');
  assert.deepEqual(alerts, [], 'subagent completion makes no alert');

  // 부모 스레드의 턴은 그대로 카드에 반영된다
  append(parent, { type: 'task_started', turn_id: 'p1', started_at: Math.floor(Date.now() / 1000) });
  append(parent, { type: 'task_complete', turn_id: 'p1', last_agent_message: 'done' });
  await watcher.poll(false);
  const s = [...sessions.map.values()][0];
  assert.equal(s.sessionId, 'root-1');
  assert.equal(s.alert && s.alert.kind, 'done');
  assert.deepEqual(alerts, ['done']);
});

test('isSubagent recognises each marker on its own', () => {
  const { isSubagent } = CodexRollouts;
  assert.equal(isSubagent({ source: 'vscode', thread_source: 'user' }), false);
  assert.equal(isSubagent({ thread_source: 'subagent' }), true);
  assert.equal(isSubagent({ parent_thread_id: 'x' }), true);
  assert.equal(isSubagent({ source: { subagent: {} } }), true);
  assert.equal(isSubagent({ source: 'exec' }), false);
  assert.equal(isSubagent(null), false);
});

function sql(query) {
  return execFileSync('/usr/bin/sqlite3', [path.join(tempHome, 'state_5.sqlite'), query], { encoding: 'utf8' });
}

test('only stored user conversations accept hooks and each card carries its current conversation name', async (t) => {
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(String(line)));
  const sent = [];
  const alerts = [];
  const sessions = new Sessions(new Config(), { send: (state) => sent.push(state) });
  sessions.on('alert', (kind) => alerts.push(kind));
  const watcher = new CodexRollouts(sessions);
  t.after(() => { clearInterval(sessions.staleTimer); watcher.stop(); });
  sql(`CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, cwd TEXT, originator TEXT, thread_source TEXT, archived INTEGER, rollout_path TEXT);
    INSERT INTO threads (id, name, cwd, originator, thread_source, archived) VALUES
      ('one', '설정 화면 개선', '/work/shared', 'Codex Desktop', 'user', 0),
      ('two', '알림 오류 수정', '/work/shared', 'Codex Desktop', 'user', 0),
      ('child', '내부 작업', '/work/shared', 'Codex Desktop', 'subagent', 0),
      ('archived', '보관된 작업', '/work/shared', 'Codex Desktop', 'user', 1),
      ('unopened', '다른 대화', '/work/shared', 'Codex Desktop', 'user', 0),
      ('cli', 'CLI 작업', '/work/cli', 'codex-tui', 'user', 0);`);
  rollout('one', 'Codex Desktop', '/work/shared', 'one');
  const secondFile = rollout('two', 'Codex Desktop', '/work/shared', 'two');
  append(secondFile, { type: 'task_started', started_at: Math.floor(Date.now() / 1000) - 30 });
  append(secondFile, { type: 'task_complete' });
  rollout('child', 'Codex Desktop', '/work/shared', 'child', { thread_source: 'subagent' });
  rollout('archived', 'Codex Desktop', '/work/shared', 'archived');
  await watcher.poll(true);
  assert.equal(sessions.map.size, 2, 'one card for each non-archived user conversation');
  assert.deepEqual(sent.at(-1).cards.map((c) => [c.name, c.threadTitle]), [
    ['shared', '설정 화면 개선'], ['shared', '알림 오류 수정'],
  ]);
  const one = sessions.byId.get('codex:one');
  const key = one.key;
  for (const id of ['temporary', 'child', 'archived']) {
    for (const type of ['session_start', 'user_prompt_submit', 'pre_tool_use', 'stop', 'session_end']) {
      await watcher.handleHook({ agent: 'codex', type, cwd: '/work/shared', session_id: id,
        message: '__PRIVATE_LOG_TEST__', tool_input: { command: '__PRIVATE_LOG_TEST__' } });
    }
  }
  assert.equal(sessions.map.size, 2, 'temporary and internal hooks cannot create or remove user cards');
  await watcher.handleHook({ agent: 'codex', type: 'stop', cwd: '/work/shared', session_id: 'one', thread_source: 'subagent' });
  assert.equal(one.alert, null, 'a child hook carrying its parent session id does not complete the parent');
  await watcher.handleHook({ agent: 'codex', type: 'session_end', cwd: '/work/shared', session_id: 'unopened' });
  assert.equal(sessions.map.size, 2, 'ending a known thread with no card leaves other cards alone');
  await watcher.handleHook({ agent: 'codex', type: 'user_prompt_submit', cwd: '/work/shared/subdir', session_id: 'one' });
  await watcher.handleHook({ agent: 'codex', type: 'stop', cwd: '/work/shared', session_id: 'one' });
  assert.equal(sessions.map.size, 2, 'rollout and hook events share the same conversation card');
  assert.equal(one.cwd, '/work/shared');
  assert.equal(one.desktop, true);
  assert.equal(one.origin.bundleId, 'com.openai.codex');
  assert.equal(one.alert.kind, 'done');
  assert.equal(sessions.byId.get('codex:two').alert, null, 'completion belongs to its own conversation');
  const lastEvent = one.lastEvent;
  sql("UPDATE threads SET name='설정 창 개선 완료' WHERE id='one';");
  await watcher.poll(false);
  assert.equal(one.key, key, 'renaming keeps card identity');
  assert.equal(one.lastEvent, lastEvent, 'metadata polling does not keep idle conversations alive');
  assert.equal(sent.at(-1).cards.find((c) => c.key === key).threadTitle, '설정 창 개선 완료');
  sql("UPDATE threads SET archived=1 WHERE id='two';");
  await watcher.poll(false);
  assert.equal(sessions.map.size, 1, 'archiving removes the matching card even if the rollout remains');
  const alertCount = alerts.length;
  sql("UPDATE threads SET archived=0 WHERE id='two';");
  await watcher.poll(false);
  assert.equal(sessions.map.size, 2, 'unarchiving restores its conversation card');
  assert.equal(alerts.length, alertCount, 'unarchiving does not replay old completion alerts');
  assert.equal(sessions.byId.get('codex:two').alert, null, 'restored history remains acknowledged');
  await watcher.handleHook({ agent: 'codex', type: 'session_start', cwd: '/work/cli', session_id: 'cli' });
  assert.equal(sessions.byId.get('codex:cli').desktop, undefined, 'stored CLI conversations still accept hooks');
  const cliKey = sessions.byId.get('codex:cli').key;
  const cliCard = () => sent.at(-1).cards.find((card) => card.key === cliKey);
  assert.equal(cliCard().threadTitle, 'CLI 작업');
  sql("UPDATE threads SET name='이름 변경' WHERE id='cli';");
  await watcher.poll(false);
  assert.equal(cliCard().threadTitle, '이름 변경');
  sql("UPDATE threads SET name=NULL WHERE id='cli';");
  await watcher.poll(false);
  assert.equal(cliCard().threadTitle, '');
  assert.equal(cliCard().name, 'cli');

  const oldDir = path.join(tempHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(oldDir, { recursive: true });
  const oldFile = path.join(oldDir, 'rollout-old-one.jsonl');
  fs.renameSync(path.join(day, 'rollout-2026-09-23T00-00-00-one.jsonl'), oldFile);
  sql("UPDATE threads SET rollout_path='" + oldFile.replace(/'/g, "''") + "' WHERE id='one';");
  for (const d of ['24', '25', '26']) fs.mkdirSync(path.join(tempHome, 'sessions', '2026', '09', d), { recursive: true });
  await watcher.poll(false);
  assert.ok(sessions.byId.has('codex:one'), 'an active old conversation survives the recent date directory limit');
  const decisions = logs.filter((line) => line.includes('[codexapp] hook decision '));
  assert.ok(decisions.some((line) => line.includes('unrecognized_thread') && line.includes('temporary')));
  assert.ok(decisions.map((line) => JSON.parse(line.slice(line.indexOf('{'))))
    .some((entry) => entry.reason === 'archived' && entry.id === 'archived'));
  assert.equal(decisions.filter((line) => line.includes('"id":"temporary"')).length, 1,
    'repeated tool events from the same excluded session log its decision once');
  assert.ok(logs.some((line) => line.includes('[sessions] card created ')));
  assert.ok(logs.some((line) => line.includes('[sessions] card removed ') && line.includes('archived')));
  assert.equal(logs.some((line) => line.includes('__PRIVATE_LOG_TEST__')), false,
    'diagnostics do not retain hook message or tool input');
  const diagnostics = watcher.diagnostics();
  assert.ok(diagnostics.hooks.ignored >= 15);
  assert.ok(diagnostics.lastPollAt > 0);
  sql('ALTER TABLE threads RENAME TO unavailable_threads;');
  await watcher.poll(false);
  await watcher.poll(false);
  const failures = logs.filter((line) => line.includes('[codexapp] metadata status ') && line.includes('unavailable'));
  assert.equal(failures.length, 1, 'persistent metadata failure logs once until its state changes');
  assert.equal(watcher.diagnostics().metadata.reason, 'sqlite_error');
  assert.match(watcher.diagnostics().metadata.detail, /no such table/);
  assert.equal(sessions.byId.get('codex:one').threadTitle, '설정 창 개선 완료', 'metadata failure preserves last known title');
  sql('ALTER TABLE unavailable_threads RENAME TO threads;');
  await watcher.poll(false);
  assert.equal(watcher.diagnostics().metadata.status, 'available', 'diagnostics expose recovery');
});
