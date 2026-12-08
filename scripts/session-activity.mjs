import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MARKER_NAME = /^[0-9a-f-]{36}\.json$/i;
const FINISHED_TTL_MS = 15 * 60_000;
const HEARTBEAT_MS = 4_000;
const HEARTBEAT_TTL_MS = 30_000;

export function codexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

export function activityDir() {
  const home = process.platform === 'win32' ? codexHome().toLowerCase() : codexHome();
  const scope = createHash('sha256').update(home).digest('hex').slice(0, 24);
  return path.join(os.tmpdir(), 'antigravity-codex-mcp-' + scope);
}

export async function checkDirectory(dir, create) {
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Unsafe Codex Live activity directory: ' + dir);
  }
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function readRecords(dir) {
  try {
    await checkDirectory(dir, false);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const now = Date.now();
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !MARKER_NAME.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const stat = await fs.stat(file);
      if (stat.size > 2048) continue;
      const record = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!THREAD_ID.test(record.threadId) || !Number.isSafeInteger(record.pid) ||
          record.pid < 1 || !Number.isFinite(record.startedAt) ||
          !['running', 'completed', 'aborted'].includes(record.status)) continue;
      const alive = record.status === 'running' && processAlive(record.pid);
      if (now - stat.mtimeMs > FINISHED_TTL_MS && !alive) {
        // The owner uses a unique file name for each turn.
        await fs.rm(file, { force: true });
        continue;
      }
      records.push({
        ...record,
        name: entry.name,
        ownerAlive: alive && now - stat.mtimeMs <= FINISHED_TTL_MS,
        live: alive && now - stat.mtimeMs <= HEARTBEAT_TTL_MS,
        updatedAt: stat.mtimeMs,
      });
    } catch {
      // A marker can be replaced or removed while this process is listing it.
    }
  }
  return records;
}

export async function readSessionActivity() {
  const byThread = new Map();
  for (const record of await readRecords(activityDir())) {
    const id = record.threadId.toLowerCase();
    const next = record.status === 'running' && !record.live
      ? { ...record, status: 'unknown' }
      : record;
    if (!byThread.has(id) || byThread.get(id).startedAt <= next.startedAt) {
      byThread.set(id, next);
    }
  }
  return byThread;
}

export class ThreadBusyError extends Error {}

export function createSessionActivity() {
  const dir = activityDir();
  const name = randomUUID() + '.json';
  const file = path.join(dir, name);
  const pendingFile = file + '.tmp';
  const record = { threadId: '', pid: process.pid, startedAt: Date.now(), status: 'running' };
  let heartbeat;
  let writing = Promise.resolve();

  function publish() {
    const data = JSON.stringify(record);
    const next = writing.then(async () => {
      await fs.writeFile(pendingFile, data, { mode: 0o600 });
      await fs.rename(pendingFile, file);
    });
    writing = next.catch(() => {});
    return next;
  }

  return {
    async start(threadId, claim = false) {
      if (!THREAD_ID.test(threadId) || record.threadId) return;
      record.threadId = threadId.toLowerCase();
      try {
        await checkDirectory(dir, true);
        await publish();
        if (claim) {
          // Publish before checking so simultaneous processes cannot both
          // proceed. If both see a competing claim, both may return busy.
          const competing = (await readRecords(dir)).some((other) =>
            other.name !== name && other.threadId === record.threadId && other.ownerAlive);
          if (competing) throw new ThreadBusyError('Codex is already resuming thread ' + record.threadId);
        }
        heartbeat = setInterval(() => { void publish().catch(() => {}); }, HEARTBEAT_MS);
        heartbeat.unref();
      } catch (e) {
        await fs.rm(file, { force: true }).catch(() => {});
        await fs.rm(pendingFile, { force: true }).catch(() => {});
        record.threadId = '';
        throw e;
      }
    },

    async finish(status) {
      clearInterval(heartbeat);
      if (!record.threadId) return;
      record.status = status;
      record.finishedAt = Date.now();
      try {
        await publish();
      } finally {
        await fs.rm(pendingFile, { force: true }).catch(() => {});
      }
    },
  };
}
