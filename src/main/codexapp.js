const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createHash } = require('crypto');
const diag = require('./diag');
const { sessionIdKey } = require('./sessions');

// Codex 데스크톱 앱 세션 감지 (2026-09-23).
//
// 데스크톱 앱은 스레드 전부를 app-server 프로세스 하나(cwd "/")로 돌리므로
// 프로세스 스캔으로는 세션을 알 수 없다. 대신 Codex가 스레드마다 쓰는 세션
// 기록 파일(~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)을 감시한다. 실측
// (codex 0.155): 첫 줄 session_meta에 id, cwd, originator("Codex Desktop",
// "codex_work_desktop"; CLI는 "codex-tui")가 있고, 턴마다 event_msg로
// task_started(started_at), task_complete, turn_aborted가 기록된다. 허용
// 요청은 파일에 남지 않으므로 그것은 hook(앱에서 실행될 경우)에 맡긴다.
//
// 서브에이전트 (codex 0.159 multi_agent v2, 2026-10-01 실측): 사용자 스레드가
// 띄우는 서브에이전트도 스레드마다 rollout 파일을 따로 쓴다. session_meta에
// thread_source "subagent", source {subagent: {thread_spawn: ...}},
// parent_thread_id가 있고 originator와 cwd는 부모와 같다 (사용자 스레드는
// thread_source "user", source "vscode"). 코드 리뷰 한 번에 서브에이전트 15개가
// 돌아 카드 15장과 완료 알림 15번이 생겼으므로, 서브에이전트 파일은 카드로
// 만들지 않는다. 부모 스레드의 턴이 서브에이전트가 도는 동안 계속 작업 중으로
// 기록되므로 부모 카드만으로 진행 상태가 보인다.
//
// 파일 이벤트를 세션 이벤트로 바꿔 Sessions.handleEvent로 흘려보내므로 카드
// 상태 규칙(작업 중, 완료, 해소)은 hook 경로와 같다. 카드 클릭은 origin의
// bundle id로 Codex 앱을 앞으로 가져온다.
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const execFileAsync = promisify(execFile);
const POLL_MS = 5 * 1000;
const DAY_DIRS = 3;
// 이 시간 안에 기록이 갱신된 스레드만 살아 있는 세션으로 본다. 앱은 스레드를
// 며칠씩 열어 두므로 마지막 활동 기준으로 자른다
const LIVE_MS = 3 * 60 * 60 * 1000;
const HEADER_CHUNK_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 512 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const BUNDLE_ID = 'com.openai.codex';

function isDesktop(originator) {
  return /desktop/i.test(String(originator || ''));
}

// session_meta payload가 서브에이전트 스레드의 것인지. 세 가지 표식 중 하나라도
// 있으면 서브에이전트로 본다 (버전에 따라 일부만 있을 수 있다)
function isSubagent(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.thread_source === 'subagent') return true;
  if (p.parent_thread_id) return true;
  return !!(p.source && typeof p.source === 'object' && p.source.subagent);
}

class CodexRollouts {
  constructor(sessions) {
    this.sessions = sessions;
    this.files = new Map(); // file -> 상태
    this.timer = null;
    this.watcher = null;
    this.watchTimer = 0;
    this.threads = new Map();
    this.polling = null;
    this.hookQueue = Promise.resolve();
    this.metadata = { status: 'not_read', lastSuccessAt: 0 };
    this.hooks = { received: 0, accepted: 0, ignored: 0, failed: 0 };
    this.lastPollAt = 0;
    this.lastPollMs = 0;
    this.lastSummaryAt = 0;
    this.lastSummary = '';
  }

  start(unreadTurns = '', hiddenTurns = '') {
    const hashes = (text) => new Set(text.split(',').filter((id) => /^[a-f0-9]{64}$/.test(id)));
    this.unreadTurns = hashes(unreadTurns);
    this.hiddenTurns = hashes(hiddenTurns);
    const ready = this.poll(true).finally(() => {
      this.unreadTurns.clear();
      this.hiddenTurns.clear();
    });
    this.timer = setInterval(() => this.poll(false), POLL_MS);
    return ready;
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.watchTimer);
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch (e) {
        // 이미 닫힘
      }
      this.watcher = null;
    }
  }

  ensureWatcher() {
    if (this.watcher || !fs.existsSync(SESSIONS_DIR)) return;
    try {
      const watcher = fs.watch(SESSIONS_DIR, { recursive: true }, () => {
        clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => this.poll(false), 500);
      });
      watcher.on('error', (e) => {
        diag.changed('codexapp', 'watch status', 'watcher', e.code || e.name,
          { status: 'failed', code: e.code || e.name });
        if (this.watcher === watcher) this.watcher = null;
        try {
          watcher.close();
        } catch (closeErr) {
          // 이미 닫힘
        }
      });
      this.watcher = watcher;
      diag.changed('codexapp', 'watch status', 'watcher', 'ready', { status: 'ready' });
    } catch (e) {
      diag.changed('codexapp', 'watch status', 'watcher', e.code || e.name,
        { status: 'failed', code: e.code || e.name });
    }
  }

  // 최근 날짜 폴더의 rollout 파일 목록 (경로, 수정 시각, 크기)
  listFiles() {
    const list = (dir) => {
      try {
        return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse();
      } catch (e) {
        return [];
      }
    };
    const dayDirs = [];
    for (const y of list(SESSIONS_DIR)) {
      for (const m of list(path.join(SESSIONS_DIR, y))) {
        for (const d of list(path.join(SESSIONS_DIR, y, m))) {
          dayDirs.push(path.join(SESSIONS_DIR, y, m, d));
          if (dayDirs.length >= DAY_DIRS) break;
        }
        if (dayDirs.length >= DAY_DIRS) break;
      }
      if (dayDirs.length >= DAY_DIRS) break;
    }
    const out = [];
    for (const dir of dayDirs) {
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
      } catch (e) {
        continue;
      }
      for (const n of names) {
        const file = path.join(dir, n);
        try {
          const st = fs.statSync(file);
          out.push({ file, mtime: st.mtimeMs, size: st.size });
        } catch (e) {
          // 사이에 지워진 파일
        }
      }
    }
    const listed = new Set(out.map((f) => f.file));
    for (const thread of this.threads.values()) {
      const file = thread.rollout_path;
      if (thread.archived || !isDesktop(thread.originator) || !file || listed.has(file)) continue;
      if (!path.resolve(file).startsWith(SESSIONS_DIR + path.sep)) continue;
      try {
        const st = fs.statSync(file);
        out.push({ file, mtime: st.mtimeMs, size: st.size });
        listed.add(file);
      } catch (e) {}
    }
    return out;
  }

  async readThreads() {
    try {
      const names = fs.readdirSync(CODEX_HOME).filter((n) => /^state_\d+\.sqlite$/.test(n));
      names.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
      if (!names.length) {
        this.metadataStatus('unavailable', 'database_missing');
        return null;
      }
      const { stdout } = await execFileAsync('/usr/bin/sqlite3', [
        '-readonly', '-json', path.join(CODEX_HOME, names[0]),
        "SELECT id, name, cwd, originator, archived, rollout_path FROM threads WHERE thread_source = 'user';",
      ], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
      const threads = new Map(JSON.parse(stdout || '[]').map((t) => [t.id, t]));
      this.metadataStatus('available', '', names[0]);
      return threads;
    } catch (e) {
      // 일시적으로 메타데이터를 못 읽으면 마지막 제목과 rollout 감지를 유지한다.
      const detail = String(e.stderr || '').trim().slice(0, 300);
      this.metadataStatus('unavailable', e.killed ? 'query_timeout' : detail ? 'sqlite_error' : String(e.code || e.name),
        undefined, detail);
      return null;
    }
  }

  poll(initial) {
    if (this.polling) return this.polling;
    const started = Date.now();
    this.polling = this.readThreads().then((threads) => {
      if (threads) this.threads = threads;
      this.scanFiles(initial);
      for (const s of this.sessions.map.values()) {
        if (s.agent !== 'codex') continue;
        const thread = this.threads.get(s.sessionId);
        if (thread) this.sessions.setTitle(s.key, thread.name);
      }
      this.lastPollAt = Date.now();
      this.lastPollMs = this.lastPollAt - started;
      const summary = { storedThreads: this.threads.size, ...this.fileCounts,
        cards: this.sessions.map.size, hooks: { ...this.hooks }, metadata: this.metadata.status };
      const signature = JSON.stringify(summary);
      if (signature !== this.lastSummary && (!this.lastSummaryAt || this.lastPollAt - this.lastSummaryAt >= 60000)) {
        diag.log('codexapp', 'poll summary', { ...summary, durationMs: this.lastPollMs });
        this.lastSummary = signature;
        this.lastSummaryAt = this.lastPollAt;
      }
    }).finally(() => { this.polling = null; });
    return this.polling;
  }

  handleHook(evt) {
    this.hooks.received++;
    this.hookQueue = this.hookQueue.then(async () => {
      const id = evt.session_id;
      if (!id || isSubagent(evt)) {
        this.hookDecision(evt, 'ignored', id ? 'subagent' : 'missing_session_id');
        return false;
      }
      let thread = this.threads.get(id);
      let rollout = [...this.files.values()].find((st) => !st.ignored && st.id === id);
      if (!thread && !rollout) {
        await this.poll(false);
        thread = this.threads.get(id);
        rollout = [...this.files.values()].find((st) => !st.ignored && st.id === id);
      }
      if ((!thread && !rollout) || (thread && thread.archived)) {
        this.hookDecision(evt, 'ignored', thread?.archived ? 'archived' : 'unrecognized_thread');
        return false;
      }
      const desktop = !!rollout || isDesktop(thread.originator);
      this.sessions.handleEvent(Object.assign({}, evt, {
        cwd: thread ? thread.cwd : rollout.cwd,
        desktop,
        event_source: 'hook',
        ...(desktop ? { bundle_id: BUNDLE_ID, term_program: '' } : {}),
      }));
      const s = this.sessions.byId.get(sessionIdKey('codex', id));
      if (s && thread) this.sessions.setTitle(s.key, thread.name);
      this.hookDecision(evt, 'accepted', thread ? 'stored_user_thread' : 'desktop_rollout');
      return true;
    }).catch((e) => {
      this.hooks.failed++;
      diag.changed('codexapp', 'hook error', evt.session_id || '', e.code || e.name,
        { id: evt.session_id || '', eventType: evt.type, code: e.code || e.name });
      return false;
    });
    return this.hookQueue;
  }

  metadataStatus(status, reason, database, detail = '') {
    this.metadata = { status, reason, database: database || this.metadata.database || '',
      detail,
      lastSuccessAt: status === 'available' ? Date.now() : this.metadata.lastSuccessAt };
    diag.changed('codexapp', 'metadata status', 'catalog', [status, reason, detail], this.metadata);
  }

  hookDecision(evt, outcome, reason) {
    this.hooks[outcome]++;
    diag.changed('codexapp', 'hook decision', evt.session_id || '', [outcome, reason],
      { id: evt.session_id || '', outcome, reason, firstEventType: evt.type });
  }

  diagnostics() {
    return { metadata: { ...this.metadata }, hooks: { ...this.hooks }, lastPollAt: this.lastPollAt,
      lastPollMs: this.lastPollMs, files: { ...this.fileCounts } };
  }

  scanFiles(initial) {
    this.ensureWatcher();
    const now = Date.now();
    const seen = new Set();
    const listed = this.listFiles();
    for (const f of listed) {
      if (now - f.mtime > LIVE_MS) continue;
      seen.add(f.file);
      let st = this.files.get(f.file);
      const changed = st && (f.size !== st.size || f.mtime !== st.mtime);
      if (!st || (st.pending && changed) || (st.archived && !this.threads.get(st.id)?.archived)) {
        const scanned = st?.pending && f.size > st.size ? st.scanned : 0;
        st = this.open(f, initial || !!st?.archived, scanned);
        this.files.set(f.file, st);
      } else if (!st.ignored && this.threads.get(st.id)?.archived) {
        this.close(st, 'archived');
        st.ignored = true;
        st.archived = true;
      } else if (!st.ignored && changed) {
        this.readNew(st, f);
      }
    }
    const liveIds = new Set([...seen].map((file) => this.files.get(file)).filter((st) => !st.ignored).map((st) => st.id));
    for (const [file, st] of [...this.files]) {
      if (seen.has(file)) continue;
      this.files.delete(file);
      if (!st.ignored && !liveIds.has(st.id)) {
        this.close(st, listed.some((f) => f.file === file) ? 'inactive' : 'rollout_missing_or_unlisted');
      }
    }
    this.fileCounts = { listed: listed.length, recent: seen.size, watched: this.files.size,
      ignored: [...this.files.values()].filter((st) => st.ignored).length };
  }

  // 파일 머리에서 session_meta를 읽어 데스크톱 스레드인지 판정하고 카드를 만든다.
  // initial(앱 시작 시 이미 있던 파일)이면 꼬리로 현재 상태만 잡고 알림은 내지
  // 않는다. 실행 중에 새로 생긴 파일은 처음부터 이벤트로 처리한다
  open(f, initial, scanned) {
    const meta = this.readMeta(f, scanned);
    // 첫 줄을 쓰는 중이면 다음 변경부터 이어 읽는다. 이후 기록되는 턴은 실시간 이벤트다.
    if (meta.pending) return { ...meta, ignored: true, size: f.size, mtime: f.mtime };
    if (meta.reason || !isDesktop(meta.originator) || !meta.cwd) {
      if (meta.reason || !meta.cwd) diag.log('codexapp', 'rollout ignored',
        { file: path.basename(f.file), reason: meta.reason || 'missing_directory' });
      return { ignored: true };
    }
    if (meta.subagent) {
      diag.log('codexapp', 'subagent thread ignored', { id: meta.id, parent: meta.parent, cwd: meta.cwd });
      return { ignored: true };
    }
    if (this.threads.get(meta.id)?.archived) {
      return { ignored: true, archived: true, id: meta.id };
    }
    const st = {
      file: f.file,
      id: meta.id,
      cwd: meta.cwd,
      originator: meta.originator,
      mtime: f.mtime,
      size: f.size,
      offset: meta.headerEnd,
      partial: '',
      working: false,
      turnStartedAt: 0,
    };
    diag.log('codexapp', 'thread ' + (initial ? 'found' : 'started'), { id: st.id, cwd: st.cwd, originator: st.originator });
    this.emit(st, { type: 'session_start' });
    if (initial) {
      // 꼬리에서 마지막 턴 상태만 복원한다 (지난 완료 알림을 다시 울리지 않는다)
      this.readLastTurn(st);
      if (st.working) this.emit(st, { type: 'user_prompt_submit', turn_started_at: st.turnStartedAt });
      if (st.hidden) {
        const session = this.sessions.byId.get(sessionIdKey('codex', st.id));
        if (session && !session.alert) this.sessions.hideCard(session);
        delete st.hidden;
      } else if (st.unread) {
        this.sessions.restoreDone(st.id, st.unread.ts, st.unread.duration);
        delete st.unread;
      }
      st.offset = f.size;
    } else {
      this.readNew(st, f);
    }
    return st;
  }

  readMeta({ file, size }, offset = 0) {
    const limit = Math.min(size, MAX_HEADER_BYTES);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const chunk = Buffer.allocUnsafe(Math.min(HEADER_CHUNK_BYTES, limit - offset));
      while (offset < limit) {
        const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - offset), offset);
        if (!n) break;
        const newline = chunk.subarray(0, n).indexOf(10);
        if (newline >= 0) {
          const end = offset + newline;
          const text = offset ? this.readRange(file, 0, end) : chunk.toString('utf8', 0, newline);
          const obj = JSON.parse(text);
          if (obj?.type !== 'session_meta' || !obj.payload) return { reason: 'invalid_metadata' };
          const p = obj.payload;
          return {
            id: p.id || p.session_id || '',
            cwd: p.cwd || '',
            originator: p.originator || '',
            subagent: isSubagent(p),
            parent: p.parent_thread_id || '',
            headerEnd: end + 1,
          };
        }
        offset += n;
      }
      return offset < MAX_HEADER_BYTES ? { pending: true, scanned: offset } : { reason: 'metadata_too_large' };
    } catch (e) {
      return { reason: 'invalid_metadata' };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  readRange(file, start, end) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const len = Math.max(0, end - start);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, start);
      return buf.toString('utf8', 0, n);
    } catch (e) {
      return '';
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // 도구 출력이 길어도 마지막 작업의 시작 또는 종료를 찾을 때까지만 거슬러 올라간다.
  readLastTurn(st) {
    const limit = Math.max(st.offset, st.size - MAX_TAIL_BYTES);
    let end = st.size;
    let carry = '';
    while (end > limit) {
      const start = Math.max(limit, end - TAIL_BYTES);
      const chunk = this.readRange(st.file, start, end);
      if (!chunk) break;
      const lines = (chunk + carry).split('\n');
      if (end === st.size) st.partial = lines.pop() || '';
      carry = start > st.offset ? lines.shift() || '' : '';
      for (let i = lines.length - 1; i >= 0; i--) {
        if (this.handle(st, lines[i], false)) return;
      }
      end = start;
    }
  }

  // 지난 읽기 위치 이후에 추가된 줄만 읽어 이벤트로 처리한다
  readNew(st, f) {
    if (f.size < st.offset) {
      st.offset = 0;
      st.partial = '';
    }
    const text = st.partial + this.readRange(st.file, st.offset, f.size);
    const lines = text.split('\n');
    st.partial = lines.pop() || '';
    for (const line of lines) this.handle(st, line, true);
    st.offset = f.size;
    st.size = f.size;
    st.mtime = f.mtime;
  }

  handle(st, line, live) {
    if (!line || !line.includes('"event_msg"')) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      return; // 잘린 줄
    }
    if (obj.type !== 'event_msg' || !obj.payload) return;
    const p = obj.payload;
    if (!['task_started', 'task_complete', 'turn_aborted'].includes(p.type)) return false;
    if (!live && p.turn_id && (this.unreadTurns?.size || this.hiddenTurns?.size)) {
      const hash = createHash('sha256').update(st.id + ':' + p.turn_id).digest('hex');
      if (this.hiddenTurns?.has(hash)) st.hidden = true;
      else if (p.type === 'task_complete' && this.unreadTurns?.has(hash)) {
        st.unread = { ts: Date.parse(obj.timestamp), duration: p.duration_ms };
      }
    }
    if (p.type === 'task_started') {
      st.working = true;
      st.turnStartedAt = p.started_at ? Number(p.started_at) * 1000 : Date.parse(obj.timestamp) || Date.now();
      if (live) this.emit(st, { type: 'user_prompt_submit', turn_started_at: st.turnStartedAt });
    } else if (p.type === 'task_complete') {
      st.working = false;
      if (live) this.emit(st, { type: 'stop' });
    } else if (p.type === 'turn_aborted') {
      st.working = false;
      if (live) this.emit(st, { type: 'turn_aborted' });
    }
    return true;
  }

  emit(st, evt) {
    this.sessions.handleEvent(
      Object.assign(
        {
          agent: 'codex',
          cwd: st.cwd,
          session_id: st.id,
          desktop: true,
          bundle_id: BUNDLE_ID,
          term_program: '',
          event_source: 'rollout',
        },
        evt
      )
    );
  }

  close(st, why) {
    diag.log('codexapp', 'thread closed (' + why + ')', { id: st.id, cwd: st.cwd });
    const s = this.sessions.byId.get(sessionIdKey('codex', st.id));
    if (s) this.sessions.remove(s.key, why);
  }
}

module.exports = CodexRollouts;
module.exports.isDesktop = isDesktop;
module.exports.isSubagent = isSubagent;
module.exports.BUNDLE_ID = BUNDLE_ID;
