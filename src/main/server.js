const http = require('http');
const diag = require('./diag');

const BODY_LIMIT = 262144;

// onState: 진단용 GET /state 응답을 만드는 함수 (선택). 127.0.0.1 전용이다.
function startServer(port, onEvent, onState) {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/event') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > BODY_LIMIT) {
          diag.changed('server', 'event rejected', 'body_limit', 'body_limit', { reason: 'body_limit', limit: BODY_LIMIT });
          req.destroy();
        }
      });
      req.on('end', () => {
        let stage = 'parse';
        try {
          const evt = JSON.parse(body);
          stage = 'normalize';
          if (!evt.type) evt.type = url.searchParams.get('type') || '';
          // 어느 에이전트의 hook인지. 옛 hook 등록(인자 없음)은 claude로 본다
          if (!evt.agent) evt.agent = url.searchParams.get('agent') || 'claude';
          if (req.headers['x-term-program']) evt.term_program = req.headers['x-term-program'];
          if (req.headers['x-bundle-id']) evt.bundle_id = req.headers['x-bundle-id'];
          stage = 'dispatch';
          onEvent(evt);
        } catch (e) {
          const reason = stage === 'parse' ? 'invalid_json' : stage === 'normalize' ? 'invalid_event' : 'event_handler_error';
          diag.log('server', 'event rejected', { reason,
            name: e.name, bytes: Buffer.byteLength(body) });
        }
        res.writeHead(204);
        res.end();
      });
    } else if (req.method === 'GET' && url.pathname === '/state' && onState) {
      // 현재 카드와 사용량 상태. 패키징된 앱은 콘솔이 없으므로 문제를 볼 때
      // curl http://127.0.0.1:48923/state 로 확인한다
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(onState(), null, 2));
    } else if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  srv.listen(port, '127.0.0.1', () => {
    diag.log('server', 'listening', { port: srv.address().port });
  });
  srv.on('error', (e) => diag.log('server', 'error', { code: e.code || e.name }));
  return srv;
}

module.exports = startServer;
