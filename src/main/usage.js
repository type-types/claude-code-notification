const readClaudeUsage = require('./claude-usage');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const diag = require('./diag');

const THRESHOLDS = [80, 95];
// 진행 알림 계단: 세션은 5%, 주간 한도(전체, 모델별)는 10% 단위로
// 상향 돌파를 알린다. 세션 창(5시간)이 짧아 세밀하게 잡았다.
const STEP_SESSION = 5;
const STEP_WEEKLY = 10;

// CLI 사용량 조회는 15~25분 간격, 최근 한 시간 최대 3회로 제한한다.
// 서버의 429 응답은 다음날 자정까지 저장해 재시작 중에도 대기한다.
const POLL_MIN_MS = 15 * 60 * 1000;
const POLL_JITTER_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const OLD_MS = 2 * HOUR_MS;
const MAX_PER_HOUR = 3;
// 조회가 실패해도 마지막 값을 내리지 않는다 (사용자 요청 2026-09-23: 못 불러오면
// 마지막에 저장한 정보라도 계속 보이게). 대신 각 항목에 받은 시각(asOf)을 실어
// renderer가 오래된 값임을 표시하고, 값은 config(usageCache)에 저장해 재시작
// 직후에도 바로 보인다.

// Codex 플랜 사용량: Codex CLI가 세션 기록(rollout-*.jsonl)에 턴마다 쓰는
// token_count 이벤트의 rate_limits를 읽는다 (2026-08-15 실측: primary와
// secondary 각각 used_percent, window_minutes, resets_at). API 호출이 없는
// 수동 경로라 Claude의 statusline 경로와 성격이 같다. 파일은 세션 시작
// 날짜 폴더(YYYY/MM/DD)에 놓이고 어제 시작한 세션이 오늘도 그 파일에
// 이어 쓰므로, 최근 여러 파일에서 실제 이벤트 시각으로 값을 비교한다.
const CODEX_SESSIONS = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
const CODEX_POLL_MS = 30 * 1000;
const CODEX_TAIL_BYTES = 256 * 1024;
const CODEX_DAY_DIRS = 7;
const CODEX_MAX_FILES = 24;
const BASE_WINDOWS = [
  ['five_hour', 'session', '세션'],
  ['seven_day', 'weekly_all', '주간'],
];

// 플랜 사용량. 세 경로를 합친다:
// 1) 세션(5시간)과 주간(전체) %: Claude Code의 공식 statusline 기능.
//    hooks/statusline.sh가 stdin JSON의 rate_limits를 로컬 서버로 중계해
//    ingest()로 들어온다. 세션이 활동하는 동안 실시간 갱신, 폴링 불필요.
// 2) Claude Code의 사용량 보고서에서 플랜에 적용되는 창을 보완한다.
// 3) Codex 세션과 주간 %: Codex CLI 세션 기록 파일의 rate_limits를 읽는다
//    (위 CODEX_* 상수 설명 참고). agent: 'codex'를 붙여 renderer가 구분한다.
class Usage extends EventEmitter {
  constructor(cfg, lookup = readClaudeUsage) {
    super();
    this.cfg = cfg;
    this.lookup = lookup;
    // 합쳐진 표시 목록 [{key, label, percent, resetsAt}] 또는 null
    this.limits = null;
    this.base = null; // statusline 출처 (세션, 주간)
    this.models = null; // 폴링 출처 (모델별)
    this.codex = null; // Codex 세션 기록 출처
    this.at = { base: 0, models: 0, codex: 0 }; // 출처별 마지막 수신 시각
    this.codexFiles = new Map();
    this.touchedCodexFiles = new Set();
    this.codexTimer = null;
    this.codexWatcher = null;
    this.codexWatchTimer = null;
    this.lastPercent = {};
    this.timer = null;
    this.pollTimer = null;
    this.pollError = '';
    const history = this.cfg.get('usagePollTimes');
    const last = this.cfg.get('usageLastPoll');
    // 구버전에 남은 마지막 호출만으로도 기존 최소 간격(15분)을 적용한 최악의 경우를 복원할 수 있다.
    this.pollTimes = Array.isArray(history) ? history.filter(Number.isFinite).sort((a, b) => a - b)
      : Number.isFinite(last) && last > 0 ? [last - 2 * POLL_MIN_MS, last - POLL_MIN_MS, last] : [];
    this.loadCache();
  }

  // 지난 실행에서 저장한 마지막 사용량. 세션이 하나도 없거나 조회가 실패해도
  // 마지막 값을 보여주기 위한 것이고, 실제 데이터가 오면 자연히 덮인다.
  loadCache() {
    const c = this.cfg.get('usageCache');
    if (!c || typeof c !== 'object') return;
    for (const src of ['base', 'models', 'codex']) {
      if (Array.isArray(c[src]) && c[src].length) {
        const oldStamp = validStamp(c.at?.[src]);
        this[src] = c[src].filter((row) => row?.key && percentage(row.percent) !== null).map((row) => ({
          ...row, percent: percentage(row.percent), resetsAt: toIso(row.resetsAt),
          asOf: validStamp(row.asOf) || oldStamp,
          source: row.source || 'saved',
        }));
        this.at[src] = Math.max(0, ...this[src].map((row) => row.asOf));
        for (const row of this[src]) {
          if (row.resetsAt && !isExpired(row, Date.now())) this.lastPercent[row.key] = row.percent;
        }
      }
    }
  }

  saveCache() {
    this.cfg.set('usageCache', {
      base: this.base,
      models: this.models,
      codex: this.codex,
      at: this.at,
    });
  }

  start() {
    if (this.timer) return;
    // 저장된 마지막 값이 있으면 바로 표시한다
    if (this.base || this.models || this.codex) this.apply();
    this.timer = setInterval(() => this.expire(), 60 * 1000);
    if (this.cfg.get('usagePollBlockedUntil') > Date.now()) this.setPollError('http 429');
    this.poll();
    this.startCodex();
  }

  // Codex 세션 기록 감시. 폴더 변경 이벤트로 즉시 반응하고(디바운스 1초),
  // 이벤트를 놓쳐도 30초 폴링으로 따라잡는다. 앱 시작 뒤 폴더가 생기는 경우도
  // 폴링 때 watcher를 붙여서 재시작 없이 사용량 표시를 시작한다.
  startCodex() {
    if (this.codexTimer) return;
    this.codexPoll();
    this.codexTimer = setInterval(() => this.codexPoll(), CODEX_POLL_MS);
  }

  ensureCodexWatcher() {
    if (this.codexWatcher || !fs.existsSync(CODEX_SESSIONS)) return;
    try {
      const watcher = fs.watch(CODEX_SESSIONS, { recursive: true }, (_event, filename) => {
        // 오래전에 만든 스레드도 다시 쓰기 시작하면 최근 후보에 넣는다.
        if (typeof filename === 'string' && /^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(filename)) {
          const file = path.join(CODEX_SESSIONS, filename);
          this.touchedCodexFiles.delete(file);
          this.touchedCodexFiles.add(file);
          if (this.touchedCodexFiles.size > CODEX_MAX_FILES) this.touchedCodexFiles.delete(this.touchedCodexFiles.values().next().value);
        }
        clearTimeout(this.codexWatchTimer);
        this.codexWatchTimer = setTimeout(() => this.codexPoll(), 1000);
      });
      watcher.on('error', (e) => {
        console.error('[usage] codex watch: ' + e.message);
        if (this.codexWatcher === watcher) this.codexWatcher = null;
        try {
          watcher.close();
        } catch (closeErr) {
          // 이미 닫힌 watcher
        }
      });
      this.codexWatcher = watcher;
    } catch (e) {
      console.error('[usage] codex watch: ' + e.message);
    }
  }

  // 최근 폴더의 파일 중 변경 시각이 가까운 것만 꼬리를 읽는다.
  codexCandidates() {
    const dayDirs = [];
    const list = (dir) => {
      try {
        return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse();
      } catch (e) {
        return [];
      }
    };
    for (const y of list(CODEX_SESSIONS)) {
      for (const m of list(path.join(CODEX_SESSIONS, y))) {
        for (const d of list(path.join(CODEX_SESSIONS, y, m))) {
          dayDirs.push(path.join(CODEX_SESSIONS, y, m, d));
          if (dayDirs.length >= CODEX_DAY_DIRS) break;
        }
        if (dayDirs.length >= CODEX_DAY_DIRS) break;
      }
      if (dayDirs.length >= CODEX_DAY_DIRS) break;
    }
    const files = new Set(this.touchedCodexFiles);
    for (const dir of dayDirs) {
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
      } catch (e) {
        continue;
      }
      for (const name of names) files.add(path.join(dir, name));
    }
    const candidates = [];
    for (const file of files) {
      try {
        const st = fs.statSync(file);
        if (st.isFile()) candidates.push({ file, mtime: st.mtimeMs, size: st.size });
      } catch {
        // 회전 또는 삭제된 파일은 다음 감시 주기에서 다시 확인한다.
      }
    }
    return candidates.sort((a, b) => b.mtime - a.mtime).slice(0, CODEX_MAX_FILES);
  }

  codexPoll() {
    this.ensureCodexWatcher();
    const next = new Map();
    const rows = [];
    for (const candidate of this.codexCandidates()) {
      const cached = this.codexFiles.get(candidate.file);
      let entry = cached;
      if (!cached || cached.mtime !== candidate.mtime || cached.size !== candidate.size) {
        const windows = this.readCodexTail(candidate);
        if (windows === null) continue;
        entry = { ...candidate, windows };
      }
      next.set(candidate.file, entry);
      rows.push(...entry.windows);
    }
    this.codexFiles = next;
    this.mergeCodex(rows);
  }

  readCodexTail(candidate) {
    let fd;
    try {
      fd = fs.openSync(candidate.file, 'r');
      const length = Math.min(CODEX_TAIL_BYTES, candidate.size);
      const buffer = Buffer.alloc(length);
      const count = fs.readSync(fd, buffer, 0, length, candidate.size - length);
      const lines = buffer.toString('utf8', 0, count).split('\n');
      const latest = new Map();
      for (const line of lines) {
        if (!line.includes('"rate_limits"')) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
        const asOf = validStamp(Date.parse(event.timestamp));
        if (!asOf) continue;
        for (const row of codexRows(event.payload.rate_limits, asOf)) {
          if ((latest.get(row.key)?.asOf || 0) <= asOf) latest.set(row.key, row);
        }
      }
      return [...latest.values()];
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  codexApply(rl, asOf = Date.now()) {
    this.mergeCodex(codexRows(rl, asOf));
  }

  mergeCodex(rows) {
    if (!rows.length) return;
    const measured = [...rows, ...(this.codex || []).filter((row) => row.source !== 'saved')];
    const latestPlan = measured.filter((row) => row.plan).sort((a, b) => b.asOf - a.asOf)[0]?.plan;
    const samePlan = (row) => !latestPlan || !row.plan || row.plan === latestPlan;
    const existing = new Map((this.codex || []).filter(samePlan).map((row) => [row.key, row]));
    // 이전 버전 캐시의 asOf는 이벤트 시각 대신 파일을 읽은 시각이었다.
    for (const row of rows.filter(samePlan)) {
      const previous = existing.get(row.key);
      if (!previous || previous.source === 'saved' || row.asOf >= previous.asOf) existing.set(row.key, row);
    }
    this.codex = [...existing.values()].sort((a, b) => a.key.localeCompare(b.key));
    this.at.codex = Math.max(...this.codex.map((row) => row.asOf));
    this.apply();
  }

  mergeBase(rows, source) {
    const now = Date.now();
    const existing = new Map((this.base || []).map((row) => [row.key, row]));
    for (const row of rows) {
      const previous = existing.get(row.key);
      if (source === 'fallback' && previous?.source === 'statusline' &&
          previous.asOf + POLL_MIN_MS > now && !isExpired(previous, now)) continue;
      // 늦게 도착한 지난 창의 잔여 데이터가 현재 창을 덮지 않게 한다.
      if (Date.parse(row.resetsAt) <= now && Date.parse(previous?.resetsAt) > now) continue;
      existing.set(row.key, { ...row, asOf: now, source });
    }
    this.base = BASE_WINDOWS.map(([, key]) => existing.get(key)).filter(Boolean);
    this.at.base = Math.max(0, ...this.base.map((row) => row.asOf));
  }

  ingest(evt) {
    const rl = evt?.rate_limits;
    if (!rl) return;
    const rows = BASE_WINDOWS.map(([field, key, label]) => usageRow(rl[field], key, label)).filter(Boolean);
    if (!rows.length) return;
    this.mergeBase(rows, 'statusline');
    this.apply();
  }

  earliestPoll() {
    const now = Date.now();
    this.pollTimes = this.pollTimes.filter((time) => time + HOUR_MS > now).slice(-MAX_PER_HOUR);
    return Math.max(
      this.cfg.get('usagePollBlockedUntil') || 0,
      (this.pollTimes.at(-1) || 0) + POLL_MIN_MS,
      this.pollTimes.length === MAX_PER_HOUR ? this.pollTimes[0] + HOUR_MS + 30000 : 0
    );
  }

  nextDelay() {
    return Math.max(POLL_MIN_MS + Math.random() * POLL_JITTER_MS, this.earliestPoll() - Date.now());
  }

  poll() {
    const wait = this.earliestPoll() - Date.now();
    if (wait > 0) return this.schedule(wait);
    const now = Date.now();
    this.pollTimes.push(now);
    this.cfg.set('usagePollTimes', [...this.pollTimes]);
    this.cfg.set('usageLastPoll', now);
    this.lookup((reason, data) => {
      if (reason === 'http 429') {
        this.cfg.set('usagePollBlockedUntil', nextDayStart());
        this.setPollError(reason);
        return this.schedule(this.earliestPoll() - Date.now());
      }
      if (reason) return this.pollFail(reason);
      this.pollApply(data);
    });
  }

  pollApply(data) {
    const models = [];
    const base = new Map();
    const entries = Array.isArray(data?.limits) ? data.limits : [];
    const now = Date.now();
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const name = entry.scope?.model?.display_name;
      if (typeof name === 'string' && name.trim()) {
        const row = usageRow(entry, 'model:' + name, name);
        if (row) models.push({ ...row, asOf: now, source: 'fallback' });
        continue;
      }
      if (entry.kind === 'weekly_scoped') continue;
      const window = windowOf(entry);
      const definition = BASE_WINDOWS.find(([field]) => field === window);
      if (!definition) continue;
      const row = usageRow(entry, definition[1], definition[2]);
      if (row) base.set(row.key, row);
    }
    for (const [field, key, label] of BASE_WINDOWS) {
      if (base.has(key)) continue;
      const row = usageRow(data?.[field], key, label);
      if (row) base.set(key, row);
    }
    if (!models.length && !base.size) return this.pollFail('no usage');
    const completeReport = entries.some((entry) => ['session', 'weekly_all', 'weekly_scoped'].includes(entry?.kind));
    if (models.length || completeReport) {
      this.models = models;
      this.at.models = now;
    }
    this.mergeBase([...base.values()], 'fallback');
    if (this.cfg.get('usagePollBlockedUntil')) this.cfg.set('usagePollBlockedUntil', 0);
    const hadError = !!this.pollError;
    this.pollError = '';
    this.apply(hadError);
    this.schedule(this.nextDelay());
  }

  setPollError(reason) {
    if (reason === this.pollError) return;
    this.pollError = reason;
    this.emit('update');
  }

  pollFail(reason) {
    const safe = /^(http [1-5][0-9]{2}|login|no cli|cli failed|invalid response|unsupported|no usage|timeout|network)$/.test(reason) ? reason : 'network';
    console.error('[usage] poll: ' + safe);
    diag.log('usage', 'model poll failed', { reason: safe, lastOk: this.at.models });
    this.setPollError(safe);
    this.schedule(this.nextDelay());
  }

  schedule(ms) {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => this.poll(), ms);
  }

  apply(forceUpdate = false) {
    const now = Date.now();
    const limits = [...(this.base || []), ...(this.models || []), ...(this.codex || [])].map((row) => ({
      ...row, expired: isExpired(row, now),
    }));
    if (!limits.length) {
      if (forceUpdate) this.emit('update');
      return;
    }
    // 임계선(80, 95%)을 상향 돌파하면 소리와 번쩍임으로 한 번 알린다.
    // 한도가 임박한 것을 미리 알아야 작업 계획을 세울 수 있기 때문이다.
    // 계단(5%, 10%) 돌파는 소리 없는 진행 알림(step)으로 구분한다.
    // 리셋으로 %가 내려가면 기준도 자연히 내려가 다시 처음부터 센다.
    let crossed = false;
    let stepped = false;
    for (const l of limits) {
      if (l.expired || !l.resetsAt || now - l.asOf >= OLD_MS) {
        delete this.lastPercent[l.key];
        continue;
      }
      const codexSession = l.agent === 'codex' && l.windowMinutes > 0 && l.windowMinutes <= 300;
      const step = l.key === 'session' || codexSession ? STEP_SESSION : STEP_WEEKLY;
      const prev = this.lastPercent[l.key];
      const previousRow = this.limits?.find((row) => row.key === l.key);
      if (prev != null && (!previousRow || (!isExpired(previousRow, now) && now - previousRow.asOf < OLD_MS))) {
        for (const t of THRESHOLDS) {
          if (prev < t && l.percent >= t) crossed = true;
        }
        if (Math.floor(l.percent / step) > Math.floor(prev / step)) stepped = true;
      }
      this.lastPercent[l.key] = l.percent;
    }
    // statusline 이벤트는 턴마다 오므로 값이 바뀔 때만 알린다
    const changed = JSON.stringify(limits) !== JSON.stringify(this.limits);
    this.limits = limits;
    if (changed) {
      console.log('[usage] ' + limits.map((l) => l.label + ' ' + l.percent + '%').join(', '));
      this.saveCache();
    }
    if (changed || forceUpdate) this.emit('update');
    if (crossed) this.emit('threshold');
    else if (stepped) this.emit('step');
  }

  expire() {
    if (!this.limits) return;
    if (this.limits.some((row) => !row.expired && isExpired(row, Date.now()))) this.apply();
  }
}

// 사용량 보고서와 이전 응답 형식의 시간 창 판별: 문자열 필드에 five_hour / seven_day
// 류의 이름이 있거나, 창 길이가 초(18000, 604800), 분(300, 10080), 시간(5, 168)
// 단위로 들어 있는 경우를 모두 본다.
function windowOf(l) {
  // 2026-09-23 실측: 항목에 kind, group, percent, severity, resets_at, scope(null),
  // is_active가 있고, 응답 최상위에도 five_hour, seven_day 객체가 함께 온다
  const text = JSON.stringify([l.scope, l.kind, l.group, l.window, l.name, l.id, l.type, l.period, l.key]).toLowerCase();
  if (/five_hour|5h|five-hour|session/.test(text)) return 'five_hour';
  if (/seven_day|7d|seven-day|week/.test(text)) return 'seven_day';
  for (const f of ['window_seconds', 'window_minutes', 'window_hours', 'window', 'duration', 'period_seconds']) {
    const v = Number(l[f] ?? l.scope?.[f]);
    if (!v) continue;
    if (v === 18000 || v === 300 || v === 5) return 'five_hour';
    if (v === 604800 || v === 10080 || v === 168) return 'seven_day';
  }
  return '';
}

function percentage(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? Math.round(number) : null;
}

function usageRow(value, key, label) {
  if (!value || typeof value !== 'object') return null;
  const percent = percentage(value.used_percentage ?? value.utilization ?? value.percent ?? value.used_percent);
  const resetsAt = toIso(value.resets_at);
  if (percent === null || (value.resets_at != null && !resetsAt)) return null;
  return { key, label, percent, resetsAt };
}

function codexRows(limits, asOf) {
  if (!limits || (limits.limit_id != null && limits.limit_id !== 'codex')) return [];
  const rows = [];
  for (const field of ['primary', 'secondary']) {
    const window = limits[field];
    if (!window) continue;
    const minutes = Number(window.window_minutes);
    const label = !Number.isFinite(minutes) || minutes <= 0 ? '한도'
      : minutes <= 300 ? '세션' : minutes === 10080 ? '주간'
      : minutes >= 1440 ? Math.round(minutes / 1440) + '일' : Math.round(minutes / 60) + '시간';
    const row = usageRow(window, 'codex:' + field, label);
    if (row) rows.push({ ...row, agent: 'codex', source: 'rollout', asOf, windowMinutes: minutes || 0,
      plan: typeof limits.plan_type === 'string' ? limits.plan_type : '' });
  }
  return rows;
}

function isExpired(row, now) {
  if (!row.asOf) return true;
  if (row.resetsAt) return Date.parse(row.resetsAt) <= now;
  // 지난 버전은 만료 시 원래 수치를 0으로 쓰고 리셋 시각을 지웠다.
  return row.source === 'saved' || now - row.asOf >= OLD_MS;
}

function validStamp(value) {
  return Number.isFinite(value) && value > 0 && value <= Date.now() ? value : 0;
}

// 429 백오프 마감: 다음날 0시 (로컬 시간)
function nextDayStart() {
  const d = new Date(Date.now());
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

// 사용량 출처에 따라 resets_at은 epoch 초 또는 ISO 문자열이다.
// 어느 쪽이 와도 renderer가 쓰는 형식(new Date 인자)으로 맞춘다.
function toIso(v) {
  let time;
  if (typeof v === 'number') time = v > 1e12 ? v : v * 1000;
  else if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) time = Date.parse(v);
  const date = new Date(time);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : '';
}

module.exports = Usage;
