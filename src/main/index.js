const { app, ipcMain, Menu, shell, systemPreferences } = require('electron');
const path = require('path');
const os = require('os');
const Config = require('./config');
const Sound = require('./sound');
const startServer = require('./server');
const Sessions = require('./sessions');
const Dock = require('./dock');
const Border = require('./border');
const { Scanner, findSessionProcs } = require('./scanner');
const permission = require('./permission');
const Usage = require('./usage');
const { frontSessionKeys } = require('./front');
const CodexRollouts = require('./codexapp');
const diag = require('./diag');
const Settings = require('./settings');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

app.whenReady().then(() => {
  if (app.dock) app.dock.hide();
  diag.init();

  const cfg = new Config();
  const sound = new Sound(cfg);
  const border = new Border(cfg);
  const dock = new Dock();
  dock.create();
  const sessions = new Sessions(cfg, dock);
  const codexRollouts = new CodexRollouts(sessions);
  // 업데이트 전과 같은 턴에서만 미확인 완료와 숨긴 탭을 복원한다.
  codexRollouts.start(process.env.CC_NOTIFY_UNREAD_TURNS, process.env.CC_NOTIFY_HIDDEN_TURNS);
  delete process.env.CC_NOTIFY_UNREAD_TURNS;
  delete process.env.CC_NOTIFY_HIDDEN_TURNS;

  sessions.on('alert', (kind) => {
    sound.play();
    border.flash(sessions.pendingCount(), kind);
  });
  sessions.on('pending-changed', () => {
    border.setPending(sessions.pendingCount());
  });

  // 플랜 사용량: statusline 이벤트(공식 rate_limits)로 갱신해
  // 컨트롤 패널 게이지로 보낸다.
  // 계단(세션 5%, 주간 10%) 돌파는 패널 펼침과 바운스로 소리 없이,
  // 임계선(80, 95%) 돌파는 소리와 테두리 번쩍임까지 더해 알린다
  const usage = new Usage(cfg);
  usage.on('update', () => sessions.setUsage(usage.limits, usage.pollError));
  usage.on('step', () => sessions.pulseUsage());
  usage.on('threshold', () => {
    sound.play();
    border.flash(sessions.pendingCount(), '');
    sessions.pulseUsage();
  });
  usage.start();

  startServer(
    cfg.get('port'),
    (evt) => {
      if (evt.type === 'statusline') {
        sessions.updateClaudeTitle(evt);
        usage.ingest(evt);
      } else if (evt.agent === 'codex') codexRollouts.handleHook(evt);
      else sessions.handleEvent({ ...evt, event_source: 'hook' });
    },
    () => ({
      sessions: [...sessions.map.values()].map((s) => ({
        key: s.key,
        agent: s.agent,
        cwd: s.cwd,
        sessionId: s.sessionId,
        threadTitle: s.threadTitle || '',
        idleMin: Math.round((Date.now() - s.lastEvent) / 60000),
        desktop: !!s.desktop,
        hidden: !!s.hiddenAt,
        scanSeen: !!s.scanSeen,
        scanMiss: s.scanMiss || 0,
        alert: s.alert ? s.alert.kind : '',
        origin: s.origin,
      })),
      usage: usage.limits,
      usageAt: usage.at,
      usageError: usage.pollError,
      diagLog: diag.path(),
      diagnostics: { log: diag.context(), codex: codexRollouts.diagnostics() },
    })
  );
  new Scanner(sessions).start();
  startFrontWatch(sessions);
  setupIpc(sessions, dock);
  new Settings(cfg, border, sessions, dock);

  const trusted = systemPreferences.isTrustedAccessibilityClient(false);
  diag.log('app', 'accessibility status', { trusted });
});

app.on('before-quit', () => diag.log('app', 'quit', { uptimeSeconds: Math.round(process.uptime()) }));

app.on('window-all-closed', () => {
  // 설정 창을 닫아도 알림 감시를 계속한다
});

// 전역 단축키(Option+Enter, Option+Esc)는 2026-07-14에 제거했다.
// 완료 알림이 상시 상태가 되면서 키를 사실상 항상 점유하게 됐고,
// 사용자도 쓰지 않는 기능이었다. 알림 처리는 카드 클릭으로 한다.

// 맨 앞 창 상시 감시 (1.5초 간격, 손쉬운 사용 권한 필요):
// 1) 현재 보고 있는 창의 세션 카드를 펼쳐진 상태로 유지한다 (F-15)
// 2) 완료 알림 세션의 창이 뒤에서 앞으로 나오면 알림을 해소한다 (F-10)
// 완료 알림 오해소 방지 장치 3가지:
// 1) 전환만 인정: 알림이 뜰 때 이미 앞에 있던 창은 기준으로만 기록한다.
//    창을 앞에 둔 채 자리를 비운 사이 알림이 저절로 지워지는 것을 막는다.
// 2) 세션 폴더 이름(가장 구체적 후보)만 제목과 매칭한다. 상위 폴더 이름까지
//    쓰면 Finder 등 무관한 창에 걸린다.
// 3) 맨 앞 앱이 터미널 계열일 때만 인정한다. 프로젝트 이름이 들어간
//    브라우저 탭 제목 등에 걸리는 것을 막는다.
function startFrontWatch(sessions) {
  setInterval(() => pollFront(sessions), 1500);
}

function pollFront(sessions) {
  if (!systemPreferences.isTrustedAccessibilityClient(false)) return;
  permission.frontWindow((front) => {
    const fronts = frontSessionKeys(front, [...sessions.map.values()]);
    const frontSet = new Set(fronts);
    for (const s of sessions.map.values()) {
      const isFront = frontSet.has(s.key);
      const a = s.alert;
      if (!a || a.kind !== 'done') continue;
      if (a.wasFront === undefined) {
        a.wasFront = isFront;
      } else if (!a.wasFront && isFront) {
        console.log('[frontwatch] window focused, resolving ' + s.key);
        sessions.resolveAlert(s, 'front_window');
      } else {
        a.wasFront = isFront;
      }
    }
    sessions.setFront(fronts);
  });
}

// 창 제목 매칭 후보: 세션 폴더 이름과 그 상위 폴더 이름들 (홈 디렉토리 위는 제외).
// 워크스페이스 하위 폴더에서 실행한 세션도 워크스페이스 이름으로 창을 찾게 한다.
function titleCandidates(cwd) {
  const home = os.homedir();
  const rel = cwd.startsWith(home + '/') ? cwd.slice(home.length + 1) : cwd;
  const parts = rel.split('/').filter(Boolean);
  const candidates = parts.reverse().slice(0, 3);
  return candidates.length ? candidates : [path.basename(cwd)];
}

// 세션 프로세스(claude 또는 codex)에 SIGTERM을 보내고, 잠시 후 부모 셸도
// 종료해 VSC 터미널 탭까지 닫는다. 위젯은 즉시 제거한다 (스캔, hook 정리와 별개).
function killSession(sessions, s) {
  const sameCwd = [...sessions.map.values()].filter(
    (candidate) => candidate.agent === s.agent && candidate.cwd === s.cwd
  );
  if (sameCwd.length > 1) {
    sessions.setError(s, '같은 폴더 세션이 여러 개라 종료할 수 없음');
    return;
  }
  findSessionProcs(s.agent, s.cwd, (procs) => {
    if (!sessions.map.has(s.key)) return;
    if (procs.length === 0) {
      sessions.setError(s, '실행 중인 프로세스가 없음');
      return;
    }
    console.log('[kill] ' + s.key + ' pids ' + procs.map((p) => p.pid + '/' + p.ppid).join(' '));
    for (const p of procs) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch (err) {
        console.error('[kill] pid ' + p.pid + ': ' + err.message);
      }
    }
    setTimeout(() => {
      for (const p of procs) {
        if (p.ppid <= 1) continue;
        try {
          process.kill(p.ppid, 'SIGTERM');
        } catch (err) {
          console.error('[kill] ppid ' + p.ppid + ': ' + err.message);
        }
      }
      if (sessions.map.has(s.key)) sessions.remove(s.key, 'session_terminated');
    }, 800);
  });
}

function focusSession(sessions, s) {
  const started = Date.now();
  const clickedAlert = s.alert;
  const isCurrent = () => sessions.map.get(s.key) === s && s.alert === clickedAlert;
  const resultLog = (strategy, result) => diag.log('interaction', 'focus result',
    { key: s.key, id: s.sessionId, strategy, result, durationMs: Date.now() - started });
  function finish(strategy, result, errorMessage) {
    resultLog(strategy, result);
    if (!isCurrent()) return;
    if (errorMessage) sessions.setError(s, errorMessage);
    else if (clickedAlert) sessions.resolveAlert(s, 'card_click');
  }
  diag.log('interaction', 'focus requested', { key: s.key, id: s.sessionId, hasOrigin: !!s.origin });
  const o = s.origin || {};
  if (s.agent === 'codex' && o.bundleId === 'com.openai.codex') {
    permission.openCodexThread(s.sessionId, (result) => {
      finish('codex_thread', result, result === 'OPEN_REQUESTED' ? '' : '대화를 열 수 없음');
    });
    return;
  }
  const isVscode =
    (!o.termProgram && !o.bundleId) ||
    o.termProgram === 'vscode' ||
    /vscode/i.test(o.bundleId || '');
  if (!isVscode && o.bundleId) {
    // VSC가 아닌 출처(Claude 앱, iTerm 등)는 해당 앱을 앞으로 가져온다
    permission.activateApp(o.bundleId, (result) => {
      finish('activate_app', result, result === 'OK' ? '' : '앱을 열 수 없음');
    });
    return;
  }
  if (!systemPreferences.isTrustedAccessibilityClient(true)) {
    finish('match_window', 'accessibility_denied', '손쉬운 사용 권한 필요');
    return;
  }
  permission.focus(titleCandidates(s.cwd), (result) => {
    if (result === 'OK') return finish('match_window', result);
    if (o.termProgram !== 'vscode') return finish('match_window', result, '창을 찾을 수 없음');
    resultLog('match_window', result);
    if (!isCurrent()) return;
    // 앱을 앞으로 가져와 수동으로 세션을 찾을 수 있게 하고 해당 알림을 유지한다.
    permission.activateApp(o.bundleId || 'com.microsoft.VSCode', (fallback) => {
      finish('fallback_activate_app', fallback, fallback === 'OK' ? '해당 세션 창을 찾을 수 없음' : '앱을 열 수 없음');
    });
  });
}

// renderer는 세션 키(에이전트/cwd와 필요 시 session_id 접미사)로 카드를 가리킨다
function setupIpc(sessions, dock) {
  ipcMain.on('focus', (e, key) => {
    const s = sessions.map.get(key);
    if (!s) return;
    diag.log('interaction', 'card clicked', { key, id: s.sessionId, hadAlert: !!s.alert });
    focusSession(sessions, s);
  });

  // 닫기 버튼은 세션 추적을 유지하고 카드만 숨긴다.
  ipcMain.on('dismiss', (e, key) => {
    if (e.sender === dock.win?.webContents) sessions.hideCard(sessions.map.get(key));
  });

  ipcMain.on('set-card-y', (e, map) => {
    if (map && typeof map === 'object' && !Array.isArray(map)) sessions.setCardY(map);
  });

  ipcMain.on('set-placement', (e, key, side, x) => {
    if (e.sender === dock.win?.webContents) sessions.setPlacement(key, side, x);
  });

  ipcMain.on('open-usage', (e, service) => {
    if (e.sender !== dock.win?.webContents) return;
    const url = service === 'gemini' ? 'https://gemini.google.com/' :
      service === 'claude' ? 'https://claude.ai/settings/usage' : '';
    if (url) shell.openExternal(url).catch(() => diag.log('usage', 'open failed', { service }));
  });

  ipcMain.on('set-ctrl-y', (e, v) => {
    sessions.setCtrlY(v);
  });

  ipcMain.on('set-opacity', (e, v) => {
    sessions.setOpacity(v);
  });

  ipcMain.on('mouse-capture', (e, on) => {
    dock.setMouseCapture(!!on);
  });

  // renderer 진단 로그 (접기 버그 등 재현이 드문 문제의 단서)
  ipcMain.on('diag', (e, tag, event, data) => {
    diag.log(String(tag || 'renderer'), String(event || ''), data);
  });

  ipcMain.on('widget-menu', (e, key) => {
    const s = sessions.map.get(key);
    if (!s) return;
    diag.log('interaction', 'card menu opened', { key, id: s.sessionId, canTerminate: !s.desktop });
    Menu.buildFromTemplate([
      ...(s.threadTitle ? [{ label: s.threadTitle, enabled: false }] : []),
      { label: (s.agent === 'codex' ? 'Codex  ' : 'Claude Code  ') + s.cwd, enabled: false },
      { type: 'separator' },
      { label: '카드 숨기기', click: () => sessions.hideCard(s) },
      {
        label: s.desktop ? '세션 종료 (앱 스레드는 앱에서 닫기)' : '세션 종료 (터미널 닫기)',
        enabled: !s.desktop,
        click: () => killSession(sessions, s),
      },
    ]).popup({ window: dock.win });
  });
}
