const test = require('node:test');
const assert = require('node:assert/strict');
const diag = require('../src/main/diag');

test('diagnostic decisions suppress repeats and retain a process correlation id', (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  diag.changed('test', 'decision', 'thread-a', 'ignored', { reason: 'unrecognized_thread' });
  for (let i = 0; i < 20; i++) {
    diag.changed('test', 'decision', 'thread-a', 'ignored', { reason: 'unrecognized_thread' });
  }
  diag.changed('test', 'decision', 'thread-a', 'accepted', { reason: 'stored_user_thread' });
  assert.equal(lines.length, 2, 'identical decisions do not flood the log');
  const entries = lines.map((line) => JSON.parse(line.slice(line.indexOf('{'))));
  assert.deepEqual(entries.map((e) => e.reason), ['unrecognized_thread', 'stored_user_thread']);
  assert.ok(entries[0].runId);
  assert.equal(entries[0].runId, entries[1].runId);
  assert.equal(entries[0].pid, process.pid);
});
