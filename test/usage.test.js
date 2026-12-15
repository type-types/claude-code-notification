const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notify-codex-'));
process.env.CODEX_HOME = tempHome;
const Usage = require('../src/main/usage');

class Config {
  constructor() {
    this.values = { usagePollBlockedUntil: 0, usageCache: null };
  }
  get(key) {
    return this.values[key];
  }
  set(key, value) {
    this.values[key] = value;
  }
}

function stop(usage) {
  clearInterval(usage.timer);
  clearInterval(usage.codexTimer);
  clearTimeout(usage.pollTimer);
  clearTimeout(usage.codexWatchTimer);
  if (usage.codexWatcher) usage.codexWatcher.close();
}

test.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));

test('expired Codex snapshots retain their measured percentage and reset deadline', () => {
  const usage = new Usage(new Config());
  let thresholds = 0;
  usage.on('threshold', () => thresholds++);
  usage.lastPercent['codex:primary'] = 0;

  usage.codexApply({
    primary: {
      used_percent: 85,
      window_minutes: 300,
      resets_at: Math.floor(Date.now() / 1000) - 60,
    },
  });

  assert.equal(usage.limits[0].percent, 85);
  assert.equal(usage.limits[0].expired, true);
  assert.ok(Date.parse(usage.limits[0].resetsAt) < Date.now());
  assert.equal(thresholds, 0);
  stop(usage);
});

test('Codex polling starts before sessions directory exists and attaches later', () => {
  const usage = new Usage(new Config());
  usage.startCodex();
  assert.ok(usage.codexTimer, 'polling interval starts even without sessions directory');
  assert.equal(usage.codexWatcher, null);

  fs.mkdirSync(path.join(tempHome, 'sessions'), { recursive: true });
  usage.codexPoll();
  assert.ok(usage.codexWatcher, 'watcher attaches after sessions directory appears');
  const watcher = usage.codexWatcher;
  watcher.emit('error', new Error('test watcher failure'));
  assert.equal(usage.codexWatcher, null, 'watcher failure falls back without crashing');
  stop(usage);
});

test('rollout tail skips trailing rate_limits lines whose windows are null', () => {
  // codex-cli 0.155 실측: limit_id premium 줄은 primary/secondary가 null이라
  // 마지막 줄만 읽으면 게이지가 사라진다. 창 정보가 있는 이전 줄을 써야 한다.
  const day = path.join(tempHome, 'sessions', '2026', '09', '23');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, 'rollout-2026-09-23T00-00-00-test.jsonl');
  const future = Math.floor(Date.now() / 1000) + 3600;
  const line = (rl) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: rl } });
  fs.writeFileSync(
    file,
    [
      line({ limit_id: 'codex', plan_type: 'prolite', primary: { used_percent: 100, window_minutes: 10080, resets_at: future }, secondary: null }),
      line({ limit_id: 'premium', plan_type: 'prolite', primary: null, secondary: null }),
    ].join('\n') + '\n'
  );
  const usage = new Usage(new Config());
  usage.codexPoll();
  assert.ok(usage.limits, 'codex gauge present');
  assert.equal(usage.limits.length, 1);
  assert.equal(usage.limits[0].label, '주간');
  assert.equal(usage.limits[0].percent, 100);
  assert.equal(usage.limits[0].plan, 'prolite');
  assert.ok(usage.limits[0].resetsAt);
  stop(usage);
  fs.rmSync(file);
});

test('last usage is saved to config and restored on next start', () => {
  const cfg = new Config();
  const usage = new Usage(cfg);
  const future = Date.now() / 1000 + 3600;
  usage.ingest({ rate_limits: { five_hour: { used_percentage: 37, resets_at: future } } });
  usage.codexApply({ primary: { used_percent: 100, window_minutes: 10080, resets_at: future } });
  assert.ok(cfg.get('usageCache'), 'cache written');
  assert.ok(usage.limits.every((l) => l.asOf > 0), 'fresh values carry asOf');
  stop(usage);

  const again = new Usage(cfg);
  again.poll = () => {}; // 실제 CLI를 호출하지 않는다
  let updates = 0;
  again.on('update', () => updates++);
  again.start();
  assert.equal(updates, 1, 'restored values are shown immediately');
  assert.deepEqual(again.limits.map((l) => l.key + ':' + l.percent), ['session:37', 'codex:primary:100']);
  // 조회 실패는 마지막 값을 지우지 않는다
  again.pollFail('test');
  assert.equal(again.limits.length, 2);
  stop(again);
});

test('fallback session and weekly entries fill in when statusline is absent', () => {
  const usage = new Usage(new Config());
  usage.schedule = () => {};
  const future = new Date(Date.now() + 3600e3).toISOString();
  usage.pollApply({
    limits: [
      { scope: { model: { display_name: 'Fable' } }, percent: 83, resets_at: future },
      { scope: { window: 'five_hour' }, percent: 37.4, resets_at: future },
      { window_seconds: 604800, utilization: 41, resets_at: future },
    ],
  });
  assert.deepEqual(usage.limits.map((l) => l.key + ':' + l.percent), ['session:37', 'weekly_all:41', 'model:Fable:83']);

  // statusline이 방금 왔으면 그쪽이 우선한다
  usage.ingest({ rate_limits: { five_hour: { used_percentage: 40, resets_at: Date.now() / 1000 + 3600 } } });
  usage.pollApply({ limits: [{ scope: { window: 'five_hour' }, percent: 50, resets_at: future }] });
  assert.equal(usage.limits.find((l) => l.key === 'session').percent, 40);

  // 옛 형식(최상위 five_hour 객체)도 읽는다
  const u2 = new Usage(new Config());
  u2.schedule = () => {};
  u2.pollApply({ five_hour: { utilization: 12, resets_at: future }, seven_day: { utilization: 3, resets_at: future } });
  assert.deepEqual(u2.limits.map((l) => l.key + ':' + l.percent), ['session:12', 'weekly_all:3']);
  stop(usage);
  stop(u2);
});

test('primary and secondary limits keep independent threshold history', () => {
  const usage = new Usage(new Config());
  let thresholds = 0;
  usage.on('threshold', () => thresholds++);
  const limits = {
    primary: { used_percent: 90, window_minutes: 0, resets_at: Date.now() / 1000 + 3600 },
    secondary: { used_percent: 10, window_minutes: 0, resets_at: Date.now() / 1000 + 3600 },
  };

  usage.codexApply(limits);
  usage.codexApply(limits);

  assert.equal(new Set(usage.limits.map((limit) => limit.key)).size, 2);
  assert.equal(thresholds, 0, 'unchanged values do not repeat threshold alerts');
  stop(usage);
});

test('each Claude window retains its source and observation time on partial or invalid reports', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const usage = new Usage(new Config());
  usage.schedule = () => {};
  const reset = Math.floor(now / 1000) + 3600;
  usage.ingest({ rate_limits: { seven_day: { used_percentage: 42, resets_at: reset } } });
  const weeklyTime = now;
  now += 60000;
  usage.pollApply({ limits: [
    { kind: 'session', percent: 0, resets_at: reset },
    { kind: 'weekly_all', percent: 70, resets_at: reset },
  ] });
  now += 60000;
  for (const value of [null, '', true, Infinity, -1, 101]) {
    usage.ingest({ rate_limits: { five_hour: { used_percentage: value, resets_at: reset } } });
  }
  usage.ingest({ rate_limits: { seven_day: { used_percentage: 0, resets_at: 'not a date' } } });
  assert.deepEqual(usage.limits.map((l) => [l.percent, l.asOf, l.expired]),
    [[0, weeklyTime + 60000, false], [42, weeklyTime, false]]);
  now += 3600e3;
  usage.expire();
  assert.deepEqual(usage.limits.map((l) => [l.percent, l.asOf, l.expired]),
    [[0, weeklyTime + 60000, true], [42, weeklyTime, true]]);
});

test('Codex selects each latest main window by event time across changing and unchanged tails', () => {
  const day = path.join(tempHome, 'sessions', '2026', '09', '24');
  fs.mkdirSync(day, { recursive: true });
  const now = Date.now();
  function line(ago, percent, bucket = 'codex', field = 'secondary') {
    return JSON.stringify({ type: 'event_msg', timestamp: new Date(now - ago).toISOString(), payload: {
      type: 'token_count', rate_limits: { limit_id: bucket, [field]: {
        used_percent: percent, window_minutes: field === 'primary' ? 300 : 10080, resets_at: (now + 1000000) / 1000,
      } },
    } }) + '\n';
  }
  const a = path.join(day, 'rollout-a.jsonl'), b = path.join(day, 'rollout-b.jsonl');
  fs.writeFileSync(a, line(120000, 29) + line(30000, 97, 'premium') + line(10000, 33, 'codex', 'primary'));
  fs.writeFileSync(b, 'no snapshot\n');
  const usage = new Usage(new Config());
  try {
    usage.codexPoll();
    assert.deepEqual(usage.limits.map((l) => [l.percent, l.asOf]), [[33, now - 10000], [29, now - 120000]]);
    fs.appendFileSync(b, line(300000, 84) + line(1000, 101));
    usage.codexPoll();
    assert.equal(usage.at.codex, now - 10000);
    fs.appendFileSync(b, line(500, 41));
    usage.codexPoll();
    assert.deepEqual(usage.limits.map((l) => l.percent), [33, 41]);
    assert.equal(usage.at.codex, now - 500);
    fs.appendFileSync(a, 'neutral event\n');
    usage.codexPoll();
    assert.equal(usage.at.codex, now - 500, 'file activity does not freshen quota data');
  } finally {
    stop(usage);
    fs.rmSync(day, { recursive: true, force: true });
  }
});

test('legacy zero with no reset stays historical and cannot produce a new threshold alert', () => {
  const cfg = new Config();
  cfg.set('usageCache', { base: [{ key: 'session', label: '세션', percent: 0, resetsAt: '' }], at: { base: 777 } });
  const usage = new Usage(cfg);
  let thresholds = 0;
  usage.on('threshold', () => thresholds++);
  usage.apply();
  assert.deepEqual([usage.limits[0].asOf, usage.limits[0].expired], [777, true]);
  usage.ingest({ rate_limits: { five_hour: { used_percentage: 96, resets_at: Date.now() + 3600000 } } });
  assert.equal(usage.limits[0].expired, false);
  assert.equal(thresholds, 0);
});

test('fallback failure updates an empty panel once and a successful report clears it', () => {
  let reply;
  const usage = new Usage(new Config(), (callback) => callback(...reply));
  usage.schedule = () => {};
  const errors = [];
  usage.on('update', () => errors.push(usage.pollError));
  reply = ['login'];
  usage.poll();
  usage.pollFail('login');
  assert.equal(usage.limits, null);
  assert.deepEqual(errors, ['login']);
  usage.pollFail('sensitive data must never become a displayed error');
  usage.pollApply({ limits: [{ kind: 'weekly_all', percent: 54, resets_at: Date.now() + 6000000 }] });
  assert.deepEqual(errors, ['login', 'network', '']);
  assert.equal(usage.limits[0].key, 'weekly_all');
});

test('429 and rolling three requests per hour survive midnight and process restarts', (t) => {
  let now = new Date(2026, 11, 17, 23, 25).getTime();
  t.mock.method(Date, 'now', () => now);
  const cfg = new Config();
  const called = [];
  let outcome = 'no usage';
  function restart() {
    const usage = new Usage(cfg, (done) => { called.push(now); done(outcome); });
    usage.schedule = () => {};
    usage.poll();
  }
  restart();
  now += 15 * 60000;
  restart();
  now += 15 * 60000;
  outcome = 'http 429';
  restart();
  assert.equal(called.length, 3);
  now += 3 * 60000;
  restart();
  now += 3 * 60000;
  restart();
  assert.equal(called.length, 3, '00:01 is too early to discard yesterday’s recent requests');
  now += 25 * 60000;
  outcome = 'no usage';
  restart();
  assert.equal(called.length, 4);
});

test('an official CLI report can confirm zero with no reset and omit a previous model allowance', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const usage = new Usage(new Config());
  usage.schedule = () => {};
  usage.pollApply({ limits: [
    { kind: 'weekly_scoped', scope: { model: { display_name: 'Example' } }, percent: 5, resets_at: now + 500000 },
    { kind: 'weekly_all', percent: 12, resets_at: now + 500000 },
  ] });
  assert.equal(usage.models.length, 1);
  usage.pollApply({ limits: [{ kind: 'weekly_all', percent: 0, resets_at: null }] });
  assert.deepEqual(usage.limits.map((l) => [l.key, l.percent, l.expired]), [['weekly_all', 0, false]]);
  now += 3 * 3600000;
  usage.expire();
  assert.equal(usage.limits[0].expired, true);
});

test('a last-call-only cache waits exactly as long as the conservative rolling limit requires', (t) => {
  const last = Date.now();
  let now = last + 16 * 60000;
  t.mock.method(Date, 'now', () => now);
  const cfg = new Config();
  cfg.set('usageLastPoll', last);
  let calls = 0;
  const usage = new Usage(cfg, () => calls++);
  usage.schedule = () => {};
  usage.poll();
  assert.equal(calls, 0);
  now = last + 31 * 60000;
  usage.poll();
  assert.equal(calls, 1);
});
