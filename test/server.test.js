const test = require('node:test');
const assert = require('node:assert/strict');
const startServer = require('../src/main/server');

test('invalid hook JSON is diagnosed without logging its body', async (t) => {
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(String(line)));
  t.mock.method(console, 'error', (line) => logs.push(String(line)));
  const events = [];
  const server = startServer(0, (event) => {
    if (event.type === 'throw') throw new SyntaxError('__PRIVATE_LOG_TEST__');
    events.push(event);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/event', {
    method: 'POST', body: '{"message":"__PRIVATE_LOG_TEST__"',
  });
  assert.equal(response.status, 204);
  assert.equal(events.length, 0, 'invalid data does not create a session event');
  assert.ok(logs.some((line) => line.includes('[server] event rejected') && line.includes('invalid_json')));
  const handlerResponse = await fetch('http://127.0.0.1:' + server.address().port + '/event', {
    method: 'POST', body: JSON.stringify({ type: 'throw', cwd: '/work', message: '__PRIVATE_LOG_TEST__' }),
  });
  assert.equal(handlerResponse.status, 204);
  assert.ok(logs.some((line) => line.includes('[server] event rejected') && line.includes('event_handler_error')),
    'handler errors are distinguished from malformed JSON');
  assert.equal(logs.some((line) => line.includes('__PRIVATE_LOG_TEST__')), false);
});
