const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ids = ['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'];

function harness({ openError = null, deferOpen = false, hasInstalledCodex = true, trusted = false, windowResult = 'OK' } = {}) {
  const calls = [], pending = [], logs = [], errors = [], handlers = new Map();
  const permissionContext = {
    module: { exports: {} }, console,
    require(name) {
      if (name === 'fs') return { existsSync: (p) => hasInstalledCodex && p === '/Applications/Codex.app' };
      assert.equal(name, 'child_process');
      return { execFile(...args) {
        calls.push(args.slice(0, -1));
        const done = () => args.at(-1)(openError, args[0] === '/usr/bin/osascript' ? windowResult : '');
        if (deferOpen) pending.push(done);
        else done();
      } };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/permission.js'), 'utf8'), permissionContext);
  const permissions = permissionContext.module.exports;
  const electron = {
    app: { requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {} },
    ipcMain: { on: (name, handler) => handlers.set(name, handler) },
    systemPreferences: { isTrustedAccessibilityClient: () => trusted },
  };
  const mainContext = {
    console, process,
    require: (name) => {
      if (name === 'electron') return electron;
      if (name === './permission') return permissions;
      if (name === './diag') return { log: (tag, event, data) => logs.push({ tag, event, ...data }) };
      if (name === 'path') return path;
      if (name === 'os') return require('os');
      return {};
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/index.js'), 'utf8') +
    '\nglobalThis.installIpc = setupIpc;', mainContext);
  const sessions = {
    map: new Map(), setError: (s, error) => errors.push({ id: s.sessionId, error }),
    resolveAlert: (s) => { s.alert = null; },
  };
  mainContext.installIpc(sessions, {});
  const click = (s) => { sessions.map.set(s.key, s); handlers.get('focus')({}, s.key); };
  return { calls, pending, logs, errors, sessions, click, permissions };
}

function card(id) {
  return { key: 'codex:/work/shared#' + id, agent: 'codex', cwd: '/work/shared',
    sessionId: id, origin: { bundleId: 'com.openai.codex' }, alert: { kind: 'done' } };
}

test('clicking same-directory desktop cards opens each specific Codex thread without accessibility access', () => {
  const h = harness();
  for (const id of ids) {
    const s = card(id);
    h.click(s);
    assert.equal(s.alert, null);
  }
  assert.deepEqual(h.calls.map((call) => Array.from(call[1])), ids.map((id) =>
    ['-a', '/Applications/Codex.app', 'codex://threads/' + id]));
  assert.ok(h.calls.every((call) => call[0] === '/usr/bin/open' && call[2].timeout === 8000));
  assert.equal(h.errors.length, 0);
  assert.deepEqual(h.logs.filter((log) => log.event === 'focus result').map((log) =>
    [log.id, log.strategy, log.result]), ids.map((id) => [id, 'codex_thread', 'OPEN_REQUESTED']));
});

test('relocated Codex uses the application name when the standard installation is absent', () => {
  const h = harness({ hasInstalledCodex: false });
  h.click(card(ids[0]));
  assert.deepEqual(Array.from(h.calls[0][1]), ['-a', 'Codex', 'codex://threads/' + ids[0]]);
});

test('thread open failures are visible and cannot affect a replacement card', () => {
  const h = harness({ openError: new Error('open failed'), deferOpen: true });
  const s = card(ids[0]);
  h.click(s);
  const originalAlert = s.alert;
  assert.ok(originalAlert, 'alert remains while opening');
  h.pending.shift()();
  assert.equal(s.alert, originalAlert, 'failed open can be retried');
  assert.deepEqual(h.errors, [{ id: ids[0], error: '대화를 열 수 없음' }]);
  assert.equal(h.logs.at(-1).result, 'ERROR');
  h.click(s);
  h.sessions.map.set(s.key, card(ids[0]));
  h.pending.shift()();
  assert.equal(h.errors.length, 1);
});

test('successful delayed opens preserve a newer alert on the same card', () => {
  const h = harness({ deferOpen: true });
  const s = card(ids[0]);
  h.click(s);
  const nextAlert = { kind: 'permission' };
  s.alert = nextAlert;
  h.pending.shift()();
  assert.equal(s.alert, nextAlert);
});

test('app launch failures and missing accessibility permission keep terminal alerts', () => {
  const h = harness({ openError: new Error('app unavailable') });
  for (const origin of [{ bundleId: 'com.googlecode.iterm2' }, { termProgram: 'vscode' }]) {
    const s = { ...card(ids[0]), origin };
    const alert = s.alert;
    h.click(s);
    assert.equal(s.alert, alert);
  }
  assert.equal(h.errors.length, 2);
});

test('VS Code clears the alert for a matching window and keeps it after app-only fallback', () => {
  for (const windowResult of ['OK', 'NOTFOUND']) {
    const h = harness({ trusted: true, windowResult });
    const s = { ...card(ids[0]), origin: { termProgram: 'vscode' } };
    const alert = s.alert;
    h.click(s);
    assert.equal(s.alert, windowResult === 'OK' ? null : alert);
    if (windowResult === 'NOTFOUND') {
      assert.deepEqual(Array.from(h.calls.at(-1)[1]), ['-b', 'com.microsoft.VSCode']);
      assert.equal(h.errors.at(-1).error, '해당 세션 창을 찾을 수 없음');
    }
  }
});

test('missing and malformed IDs cannot dispatch another URL or create a new thread', () => {
  const h = harness();
  for (const id of [undefined, '', 'new', ids[0] + '?prompt=unexpected', '../settings', 123]) {
    h.click(card(id));
    assert.equal(h.logs.at(-1).result, 'INVALID_THREAD_ID');
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.errors.length, 6);
});

test('other apps and terminal Codex sessions retain their existing focus behavior', () => {
  const h = harness();
  h.click({ ...card(ids[0]), agent: 'claude', origin: { bundleId: 'com.anthropic.claudefordesktop' } });
  h.click({ ...card(ids[1]), origin: { termProgram: 'iTerm.app', bundleId: 'com.googlecode.iterm2' } });
  assert.deepEqual(h.calls.map((call) => Array.from(call[1])),
    [['-b', 'com.anthropic.claudefordesktop'], ['-b', 'com.googlecode.iterm2']]);
});
