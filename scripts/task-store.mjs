import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkDirectory, codexHome, THREAD_ID } from './session-activity.mjs';

export const TASK_ID = /^[a-f0-9]{32}$/;
export const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REVISION_FILE = /^revision-([0-9]{6})\.json$/;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_REVISIONS = 4096;
const MISSING = new Set(['ENOENT', 'ENOTDIR']);
const SECRETS = /\b(?:sk-(?:proj-|svcacct-)?[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{30,}|AIza[a-z0-9_-]{35}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]{12,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{12,})\b|(?:authorization\s*[:=]\s*bearer\s+|(?:api[_ -]?key|(?:access|refresh|oauth|id)[_ -]?token|client[_ -]?secret)\s*["']?\s*[:=]\s*["']?)[^\s"',;<>]+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi;

export class TaskError extends Error {}

export function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function matchesSecret(secret, hash) {
  if (typeof secret !== 'string' || !REQUEST_ID.test(secret) || !/^[a-f0-9]{64}$/.test(hash || '')) return false;
  return timingSafeEqual(Buffer.from(digest(secret), 'hex'), Buffer.from(hash, 'hex'));
}

export function redact(text, secrets = []) {
  let value = String(text ?? '').replace(SECRETS, '[已隐去凭据]');
  for (const secret of secrets) if (secret) value = value.replaceAll(secret, '[已隐去凭据]');
  return value;
}

export function safeText(value, name, max, { optional = false, secrets = [] } = {}) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > max) {
    throw new TaskError(name + ' 必须是非空文本且不超过 ' + max + ' 字节。');
  }
  if (redact(value, secrets) !== value) throw new TaskError(name + ' 含有凭据，请改用环境变量。');
  return value.trim();
}

export function taskHome() {
  return path.resolve(process.env.CODEX_MCP_STATE_DIR || path.join(codexHome(), 'codex-mcp-tasks'));
}

export function taskDirectory(id) {
  if (typeof id !== 'string' || !TASK_ID.test(id)) throw new TaskError('无效 task_id。');
  return path.join(taskHome(), 'tasks', id);
}

export async function canonicalDirectory(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new TaskError('cwd 必须是绝对目录。');
  const directory = await fs.realpath(cwd);
  if (!(await fs.stat(directory)).isDirectory()) throw new TaskError('cwd 必须是现有目录。');
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

function slotName(revision) {
  return 'revision-' + String(revision).padStart(6, '0') + '.json';
}

async function openTaskDir(id, create) {
  const directory = taskDirectory(id);
  await checkDirectory(taskHome(), create);
  await checkDirectory(path.dirname(directory), create);
  await checkDirectory(directory, create);
  return directory;
}

function sortedSlots(files) {
  return files.filter((name) => REVISION_FILE.test(name)).sort();
}

async function readLatest(directory) {
  for (let retry = 0; retry < 6; retry++) {
    const slots = sortedSlots(await fs.readdir(directory));
    const name = slots.at(-1);
    if (!name) return null;
    const file = path.join(directory, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) throw new TaskError('任务快照大小或类型无效。');
    const data = await fs.readFile(file, 'utf8');
    // An older snapshot may be compacted between listing and reading.
    if (!data) continue;
    const record = JSON.parse(data);
    if (record.schemaVersion !== 1 || record.id !== path.basename(directory) ||
        slotName(record.revision) !== name) throw new TaskError('任务快照版本无法识别。');
    return record;
  }
  throw new TaskError('任务状态正在更新，请重试。');
}

async function installNew(file, bytes) {
  const pending = path.join(path.dirname(file), '.pending-' + randomUUID());
  const handle = await fs.open(pending, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      // The link is the commit point. A competing writer cannot replace it.
      await fs.link(pending, file);
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    if (process.platform !== 'win32') {
      const directory = await fs.open(path.dirname(file), 'r').catch(() => null);
      if (directory) {
        try { await directory.sync().catch(() => {}); }
        finally { await directory.close().catch(() => {}); }
      }
    }
    return true;
  } finally {
    await fs.rm(pending, { force: true }).catch(() => {});
  }
}

async function compact(directory, revision) {
  if (revision < 3) return;
  const file = path.join(directory, slotName(revision - 2));
  // Keep the slot permanently. Removing it would let a delayed CAS resurrect it.
  await fs.truncate(file, 0).catch(() => {});
}

export async function readTask(id) {
  try {
    return await readLatest(await openTaskDir(id, false));
  } catch (error) {
    if (MISSING.has(error.code)) return null;
    throw error;
  }
}

export async function updateTask(id, change, { create = false } = {}) {
  const directory = await openTaskDir(id, create);
  for (let retry = 0; retry < 30; retry++) {
    const before = await readLatest(directory);
    if (!before && !create) throw new TaskError('任务不存在。');
    const next = await change(before);
    if (!next) return before;
    next.revision = (before?.revision || 0) + 1;
    next.updatedAt = Date.now();
    if (next.revision > MAX_REVISIONS) throw new TaskError('任务修订已达上限，请人工检查并归档。');
    const serialized = Buffer.from(JSON.stringify(next) + '\n');
    if (serialized.length > MAX_SNAPSHOT_BYTES) throw new TaskError('任务状态超出容量。');
    if (await installNew(path.join(directory, slotName(next.revision)), serialized)) {
      await compact(directory, next.revision);
      return next;
    }
    await delay(Math.min(50, 3 + retry * 3));
  }
  throw new TaskError('任务有并发更新，请用原请求标识重试。');
}

export async function listTaskRecords({ cwd, limit = 25 } = {}) {
  let entries;
  try {
    const tasks = path.join(taskHome(), 'tasks');
    await checkDirectory(taskHome(), false);
    await checkDirectory(tasks, false);
    entries = await fs.readdir(tasks, { withFileTypes: true });
  } catch (error) {
    if (MISSING.has(error.code)) return [];
    throw error;
  }
  const directory = cwd === undefined ? undefined : await canonicalDirectory(cwd);
  const records = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !TASK_ID.test(entry.name)) continue;
    const task = await readTask(entry.name);
    if (task && (directory === undefined || task.cwd === directory)) records.push(task);
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

function threadFile(id) {
  if (typeof id !== 'string' || !THREAD_ID.test(id)) throw new TaskError('无效 thread_id。');
  return path.join(taskHome(), 'threads', id.toLowerCase() + '.json');
}

export async function threadOwner(id) {
  const file = threadFile(id);
  try {
    await checkDirectory(taskHome(), false);
    await checkDirectory(path.dirname(file), false);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 128) throw new TaskError('会话归属记录无效。');
    const name = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!TASK_ID.test(name)) throw new TaskError('会话归属记录无效。');
    return name;
  } catch (error) {
    if (MISSING.has(error.code)) return null;
    throw error;
  }
}

export async function bindThread(threadId, taskId) {
  taskDirectory(taskId);
  const file = threadFile(threadId);
  await checkDirectory(taskHome(), true);
  await checkDirectory(path.dirname(file), true);
  if (await installNew(file, JSON.stringify(taskId))) return;
  if (await threadOwner(threadId) !== taskId) throw new TaskError('该 Codex 会话已归属另一任务。');
}
