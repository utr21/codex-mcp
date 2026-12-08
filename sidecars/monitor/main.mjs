import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodexQuota } from './quota.mjs';
import { listRecentSessions, findSessionById } from './session-parser.mjs';

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.CODEX_LIVE_PORT);
const token = Buffer.from(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
const LOOPBACK = '127.0.0.1';

async function readPreload() {
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR &&
      path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const file of candidates) {
    try { return await fs.readFile(file, 'utf8'); } catch {}
  }
  return '';
}

function isAuthorized(req, url) {
  const supplied = req.headers['x-sidecar-token'] || (url.pathname === '/' ? url.searchParams.get('token') : '');
  if (!token.length || typeof supplied !== 'string') return false;
  const received = Buffer.from(supplied);
  return received.length === token.length && timingSafeEqual(received, token);
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function respond(res, status, type, body, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type + '; charset=utf-8', ...headers });
  res.end(body);
}

function json(res, status, body, headers) {
  respond(res, status, 'application/json', JSON.stringify(body), headers);
}

async function start() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Set a valid ANTIGRAVITY_SIDECAR_WEB_PORT or CODEX_LIVE_PORT.');
  }
  const [indexHtml, preload, manifest] = await Promise.all([
    fs.readFile(new URL('index.html', import.meta.url), 'utf8'), readPreload(),
    fs.readFile(new URL('../../plugin.json', import.meta.url), 'utf8').then(JSON.parse),
  ]);

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://' + LOOPBACK + ':' + port); } catch {
      return json(res, 400, { error: 'invalid request URL' });
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return json(res, 200, { ok: true, version: manifest.version });
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      return respond(res, 200, 'application/javascript', preload);
    }
    if (!isAuthorized(req, url)) return json(res, 401, { error: 'unauthorized' });
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    if (url.pathname === '/') {
      const nonce = randomBytes(18).toString('base64');
      const script = '<script nonce="' + nonce + '"';
      const page = indexHtml
        .replace('<script src="/preload.js">', script + ' src="/preload.js">')
        .replace('<script>', script + '>');
      return respond(res, 200, 'text/html', page, {
        'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce +
          "'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
      });
    }
    if (url.pathname === '/api/sessions') {
      return json(res, 200, { sessions: await listRecentSessions({ limit: 15 }) });
    }
    if (url.pathname === '/api/quota') {
      return json(res, 200, await readCodexQuota(manifest.version, { force: url.searchParams.get('refresh') === '1' }));
    }
    if (url.pathname === '/api/session') {
      const data = await findSessionById(url.searchParams.get('id'));
      if (!data) return json(res, 404, { error: 'session not found' });
      const etag = '"' + createHash('sha256').update(data.meta.id + ':' + data.revision).digest('base64url') + '"';
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...BASE_HEADERS, ETag: etag });
        return res.end();
      }
      return json(res, 200, data, { ETag: etag });
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('[codex-live] ' + error.message);
      if (!res.headersSent) json(res, 500, { error: 'request failed' });
      else res.destroy();
    });
  });
  server.on('error', (error) => {
    console.error('[codex-live] ' + error.message);
    process.exitCode = 1;
  });
  server.listen(port, LOOPBACK, () => {
    console.log('[codex-live] listening on http://' + LOOPBACK + ':' + port);
  });
  const shutdown = () => server.close();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

start().catch((error) => {
  console.error('[codex-live] ' + error.message);
  process.exitCode = 1;
});
