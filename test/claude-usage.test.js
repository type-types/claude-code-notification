const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const readClaudeUsage = require('../src/main/claude-usage');

const version = '2.1.326 (Claude Code)\n';
const signedIn = { output: '{"loggedIn":true,"authMethod":"irrelevant"}' };
const cli = path.join(os.homedir(), '.local', 'bin', 'claude');
const args = [
  '--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--no-chrome',
  '--tools', '', '--output-format', 'stream-json', '--verbose', '-p', '/usage',
];
const invoke = () => new Promise((resolve) => readClaudeUsage((reason, data) => resolve({ reason, data })));
const line = (limits) => JSON.stringify({ type: 'assistant', usage_report: { rate_limits: { limits } } });

function fakeCli(t, results) {
  let n = 0;
  const calls = [];
  t.mock.method(childProcess, 'execFile', (file, argv, options, callback) => {
    const pid = 1000 + n;
    const reply = results[n++];
    assert.ok(reply, 'unexpected invocation');
    calls.push({ file, argv, options });
    let closed = false;
    queueMicrotask(() => {
      assert.equal(closed, true);
      assert.equal(readClaudeUsage.ownsPid(pid), true);
      callback(reply.error || null, reply.output || '', '');
    });
    return { pid, stdin: { end() { closed = true; } } };
  });
  return calls;
}

test('runs only the built-in usage report and returns supported, sanitized meters', async (t) => {
  const output = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    line([
      { kind: 'session', percent: 0, resets_at: null, internal: 'private' },
      { kind: 'weekly_all', percent: 38.5, resets_at: '2026-12-18T00:00:00Z' },
      { kind: 'weekly_scoped', percent: 14, scope: { model: { display_name: 'Fable', id: 'private' } } },
      { kind: 'weekly_scoped', percent: 12, scope: { surface: { display_name: 'Desktop' } } },
      { kind: 'other', percent: 5 }, { kind: 'session', percent: '4' },
      { kind: 'weekly_all', percent: -8 }, { kind: 'weekly_all', percent: 2, resets_at: 'broken' },
    ]),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'other output' }),
  ].join('\n');
  const calls = fakeCli(t, [{ output: version }, signedIn, { output }]);
  assert.deepEqual(await invoke(), { reason: '', data: { limits: [
    { kind: 'session', percent: 0, resets_at: null },
    { kind: 'weekly_all', percent: 38.5, resets_at: '2026-12-18T00:00:00.000Z' },
    { kind: 'weekly_scoped', percent: 14, resets_at: null, scope: { model: { display_name: 'Fable' } } },
  ] } });
  assert.deepEqual(calls.map((c) => [c.file, c.argv]), [
    [cli, ['--version']], [cli, ['auth', 'status', '--json']], [cli, args],
  ]);
  for (const call of calls) {
    assert.equal(call.options.cwd, os.tmpdir());
    assert.ok(call.options.maxBuffer <= 512 * 1024 && call.options.timeout <= 20000);
    assert.ok(!call.options.shell);
  }
  assert.equal(readClaudeUsage.ownsPid(1002), false);
});

for (const [name, reply, reason] of [
  ['absent rows', { output: line(null) }, 'no usage'],
  ['empty rows', { output: line([]) }, 'no usage'],
  ['plain text inside result', { output: JSON.stringify({ type: 'result', result: 'weekly at 60%' }) }, 'no usage'],
  ['unstructured text', { output: 'server response with private details' }, 'invalid response'],
  ['authentication', { error: { code: 1 }, output: '{"type":"assistant","error":"authentication_failed"}' }, 'login'],
  ['rate limit', { output: '{"type":"system","subtype":"api_retry","error_status":429}' }, 'http 429'],
  ['timeout', { error: { killed: true } }, 'timeout'],
  ['failed process with a partial report', { error: { code: 1 }, output: line([{ kind: 'session', percent: 3 }]) }, 'cli failed'],
]) {
  test('rejects ' + name, async (t) => {
    fakeCli(t, [{ output: version }, signedIn, reply]);
    assert.deepEqual(await invoke(), { reason, data: undefined });
  });
}

for (const code of [0, 1]) {
  test('a signed-out status stops before querying usage, exit ' + code, async (t) => {
    const calls = fakeCli(t, [{ output: version }, {
      error: code ? { code } : null, output: '{"loggedIn":false,"authMethod":"none","email":"private"}',
    }]);
    assert.deepEqual(await invoke(), { reason: 'login', data: undefined });
    assert.equal(calls.length, 2);
  });
}

for (const reply of [
  { error: { code: 1 }, output: 'unsupported status format' },
  { output: '{"loggedIn":"false"}' }, { output: '{}' },
]) {
  test('an inconclusive preflight leaves the structured report authoritative ' + JSON.stringify(reply), async (t) => {
    fakeCli(t, [{ output: version }, reply, { output: line([{ kind: 'weekly_all', percent: 0 }]) }]);
    assert.equal((await invoke()).reason, '');
  });
}

test('an interrupted preflight stops before a usage request', async (t) => {
  const calls = fakeCli(t, [{ output: version }, { error: { signal: 'SIGKILL' } }]);
  assert.equal((await invoke()).reason, 'timeout');
  assert.equal(calls.length, 2);
});

test('only supported versions receive the usage command', async (t) => {
  const missing = { error: { code: 'ENOENT' } };
  const calls = fakeCli(t, [{ output: '2.1.272 (Claude Code)' }, missing, missing]);
  assert.equal((await invoke()).reason, 'unsupported');
  assert.deepEqual(calls.map(call => call.argv), [['--version'], ['--version'], ['--version']]);
});

test('an older installation does not hide a supported Homebrew CLI', async (t) => {
  const output = line([{ kind: 'weekly_all', percent: 48 }]);
  const calls = fakeCli(t, [{ output: '2.1.272 (Claude Code)' }, { output: version }, signedIn, { output }]);
  assert.equal((await invoke()).data.limits[0].percent, 48);
  assert.equal(calls.at(-1).file, '/opt/homebrew/bin/claude');
});

test('checks only known absolute binary paths', async (t) => {
  const missing = { error: { code: 'ENOENT' } };
  const calls = fakeCli(t, [missing, missing, missing]);
  assert.equal((await invoke()).reason, 'no cli');
  assert.deepEqual(calls.map((c) => c.file), [cli, '/opt/homebrew/bin/claude', '/usr/local/bin/claude']);
});
