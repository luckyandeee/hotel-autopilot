// The dashboard. Only reachable from this computer; the key stays in memory and is never written down.
import { TEST_MODE } from './env.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Runner } from './runner.js';

// In production the invented hotel is not even loaded.
const testApi = TEST_MODE ? (await import('./test-day.js')).testApi : null;
const PORT = Number(process.env.PORT) || 3000;
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/guests': ['phone.html', 'text/html; charset=utf-8'],
  '/staff': ['phone.html', 'text/html; charset=utf-8'],
  '/phone.js': ['phone.js', 'text/javascript; charset=utf-8'],
  '/phone.css': ['phone.css', 'text/css; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/vendor/icons.svg': ['vendor/icons.svg', 'image/svg+xml'],
  '/vendor/bootstrap.min.css': ['vendor/bootstrap.min.css', 'text/css; charset=utf-8'],
  '/vendor/bootstrap.bundle.min.js': ['vendor/bootstrap.bundle.min.js', 'text/javascript; charset=utf-8'],
};
if (TEST_MODE) files['/test.js'] = ['test.js', 'text/javascript; charset=utf-8'];
const viewers = new Set();

const send = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
const all = (type, data) => { for (const v of viewers) send(v, type, data); };
const runner = new Runner({ onLine: (line) => all('line', line) });
const boot = Date.now(); // lets an open page notice that the server was restarted
const snapshot = () => ({ ...runner.snapshot(), boot });
let sent = '';
setInterval(() => {
  if (!viewers.size) return;
  const data = snapshot(), now = JSON.stringify(data);
  if (now !== sent) { sent = now; all('state', data); } // nothing new, nothing to send
}, 1000);

async function readBody(req) {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 10000) throw new Error('Too long'); }
  return text ? JSON.parse(text) : {};
}
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

createServer(async (req, res) => {
  try {
    // Other websites open in the browser must not be able to reach this server.
    if (![`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(req.headers.host)) return json(res, 403, { error: 'Forbidden' });
    if (req.method === 'GET' && Object.hasOwn(files, req.url)) {
      const [name, type] = files[req.url];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': name.startsWith('vendor') ? 'max-age=86400' : 'no-store' });
      const body = await readFile(new URL(`../public/${name}`, import.meta.url));
      return res.end(name === 'index.html' && !TEST_MODE ? body.toString().replace(/<!--test-->[\s\S]*?<!--\/test-->/g, '') : body);
    }
    if (req.method === 'GET' && req.url === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      viewers.add(res);
      req.on('close', () => viewers.delete(res));
      send(res, 'lines', runner.lines);
      return send(res, 'state', snapshot());
    }
    if (req.method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON only' });
      const body = await readBody(req);
      if (req.url === '/api/start') {
        const test = body.mode === 'test';
        if (test && !TEST_MODE) return json(res, 403, { error: 'Test mode is switched off in .env.' });
        const key = String(body.key || '').trim().replace(/^Bearer\s+/i, '');
        if (!test && !/^[\w-]{8,200}$/.test(key)) return json(res, 400, { error: 'Paste your hotel key.' });
        if (runner.busy) return json(res, 409, { error: 'The program is already running.' });
        const minutes = [4, 12, 30].includes(body.minutes) ? body.minutes : 12;
        runner.start(key, test ? { makeApi: () => testApi(minutes, ['hard', 'full', 'own'].includes(body.day) ? body.day : 'normal') } : {});
        all('lines', runner.lines);
      } else if (req.url === '/api/stop') runner.stop();
      else if (req.url === '/api/manual') await runner.manual(body);
      else if (req.url === '/api/answer') await runner.answer(body);
      else if (TEST_MODE && req.url === '/api/own') runner.addOwn(body);
      else if (req.url === '/api/dismiss') runner.dismissNotice(body);
      else return json(res, 404, { error: 'Not found' });
      all('state', snapshot());
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) { json(res, 400, { error: e.message }); }
}).on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. The dashboard may already be open in another terminal.` : e.message);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => console.log(`Dashboard: http://localhost:${PORT}  (${TEST_MODE ? 'test mode and live mode' : 'production: live mode only'})`));
