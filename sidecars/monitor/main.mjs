import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listRecentSessions, findSessionById } from './session-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');

function findPreloadJs() {
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR &&
      path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {}
    }
  }
  return '';
}

function readIndexHtml() {
  return fs.readFileSync(INDEX_HTML_PATH, 'utf8');
}

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.CODEX_LIVE_PORT || 0);
const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
const preloadJs = findPreloadJs();

function authorized(req, url) {
  if (url.pathname === '/preload.js' || url.pathname === '/healthz') return true;
  if (!token) return true;
  return (req.headers['x-sidecar-token'] || url.searchParams.get('token')) === token;
}

if (Number.isInteger(port) && port > 0 && port < 65536) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readIndexHtml());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ sessions: listRecentSessions({ limit: 15 }) }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      const id = url.searchParams.get('id');
      const data = id ? findSessionById(id) : null;
      if (!data) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[codex-live] listening on http://127.0.0.1:${port}`);
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  const keep = setInterval(() => {}, 60_000);
  process.on('SIGINT', () => { clearInterval(keep); process.exit(0); });
  process.on('SIGTERM', () => { clearInterval(keep); process.exit(0); });
}
