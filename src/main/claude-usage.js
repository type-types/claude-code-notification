const childProcess = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const usageArgs = [
  '--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--no-chrome',
  '--tools', '', '--output-format', 'stream-json', '--verbose', '-p', '/usage',
];
const activePids = new Set();
const supportedKinds = new Set(['session', 'weekly_all', 'weekly_scoped']);

function run(file, args, timeout, maxBuffer, callback) {
  const child = childProcess.execFile(file, args, {
    cwd: os.tmpdir(), timeout, maxBuffer, killSignal: 'SIGKILL', encoding: 'utf8',
  }, (error, output) => {
    activePids.delete(child.pid);
    callback(error, output);
  });
  if (child.pid) activePids.add(child.pid);
  child.stdin?.end();
}

function supportsReport(version) {
  const match = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 2 && (minor > 1 || (minor === 1 && patch >= 273));
}

function meter(raw) {
  if (!raw || !supportedKinds.has(raw.kind) || !Number.isFinite(raw.percent)
    || raw.percent < 0 || raw.percent > 100) return null;
  const row = { kind: raw.kind, percent: raw.percent, resets_at: null };
  if (raw.resets_at != null) {
    if (typeof raw.resets_at !== 'string' || !Number.isFinite(Date.parse(raw.resets_at))) return null;
    row.resets_at = new Date(raw.resets_at).toISOString();
  }
  if (row.kind === 'weekly_scoped') {
    const name = raw.scope?.model?.display_name;
    if (typeof name !== 'string' || !name.trim() || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name)) return null;
    row.scope = { model: { display_name: name.trim() } };
  }
  return row;
}

function readReport(error, output, callback) {
  if (error?.killed || error?.signal) return callback('timeout');
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return callback('invalid response');
  let limits = null;
  let reason = '';
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return callback('invalid response');
    }
    if (event?.type === 'assistant' || (event?.type === 'system' && event.subtype === 'api_retry')) {
      if (event.error === 'authentication_failed' || event.error_status === 401) reason = 'login';
      if (event.error === 'rate_limit' || event.error_status === 429) reason = 'http 429';
      const rows = event.type === 'assistant' && event.usage_report?.rate_limits?.limits;
      if (Array.isArray(rows)) limits = rows.map(meter).filter(Boolean);
    }
  }
  if (!error && limits?.length) return callback('', { limits });
  return callback(reason || (error ? 'cli failed' : 'no usage'));
}

function queryIfSignedIn(cli, callback) {
  run(cli, ['auth', 'status', '--json'], 5000, 16384, (error, output) => {
    if (error?.killed || error?.signal) return callback('timeout');
    if (error && !Number.isInteger(error.code)) return callback('cli failed');
    let loggedIn;
    try {
      loggedIn = JSON.parse(output)?.loggedIn;
    } catch {
      // Some versions support the usage report but do not return JSON for auth status.
    }
    if (loggedIn === false) return callback('login');
    run(cli, usageArgs, 20000, 512 * 1024, (err, report) => readReport(err, report, callback));
  });
}

function readClaudeUsage(callback) {
  const paths = [
    path.join(os.homedir(), '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude', '/usr/local/bin/claude',
  ];
  let unsupported = false;
  function check(index) {
    if (index === paths.length) return callback(unsupported ? 'unsupported' : 'no cli');
    const cli = paths[index];
    run(cli, ['--version'], 4000, 4096, (error, version) => {
      if (error?.code === 'ENOENT' || error?.code === 'EACCES') return check(index + 1);
      if (error) return callback(error.killed ? 'timeout' : 'cli failed');
      if (!supportsReport(version)) {
        unsupported = true;
        return check(index + 1);
      }
      queryIfSignedIn(cli, callback);
    });
  }
  check(0);
}

module.exports = readClaudeUsage;
module.exports.ownsPid = (pid) => activePids.has(Number(pid));
