const test = require('node:test');
const assert = require('node:assert/strict');
const { agentOf } = require('../src/main/scanner');
const readClaudeUsage = require('../src/main/claude-usage');

test('only the owned usage reader and its child are excluded from Claude sessions', (t) => {
  t.mock.method(readClaudeUsage, 'ownsPid', (id) => Number(id) === 411);
  assert.equal(agentOf('claude', '411', '1'), null);
  assert.equal(agentOf('/usr/local/bin/claude -p /usage', '415', '411'), null);
  assert.equal(agentOf('/usr/local/bin/claude -p /usage', '412', '18'), 'claude');
});

test('recognizes interactive Codex wrapper and native processes', () => {
  assert.equal(agentOf('node /usr/local/lib/node_modules/@openai/codex/bin/codex'), 'codex');
  assert.equal(agentOf('/vendor/aarch64-apple-darwin/bin/codex'), 'codex');
  assert.equal(agentOf('/vendor/aarch64-apple-darwin/bin/codex resume abc'), 'codex');
});

test('excludes Codex desktop helpers and non-interactive commands', () => {
  assert.equal(agentOf('/Applications/ChatGPT.app/Contents/Resources/codex app-server --listen stdio://'), null);
  assert.equal(agentOf('/Applications/ChatGPT.app/Contents/Resources/codex sandbox -- command'), null);
  assert.equal(agentOf('/vendor/aarch64-apple-darwin/bin/codex mcp-server'), null);
  assert.equal(agentOf('/vendor/aarch64-apple-darwin/bin/codex-code-mode-host'), null);
});

test('skips option values before classifying the first positional argument', () => {
  assert.equal(agentOf('/bin/codex --model gpt-5.6 resume abc'), 'codex');
  assert.equal(agentOf('/bin/codex --model gpt-5.6 exec prompt'), null);
});
