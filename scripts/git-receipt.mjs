import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_FILES = 120;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_TIMEOUT_MS = 4_000;
const GIT_ENV = {
  ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
};
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) {
  delete GIT_ENV[name];
}

async function git(cwd, args, signal, { input, allow = [], maxBuffer = 2 * 1024 * 1024 } = {}) {
  const command = execFileAsync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, env: GIT_ENV, encoding: 'buffer', windowsHide: true, maxBuffer, signal,
  });
  if (input !== undefined) {
    command.child.stdin.on('error', () => {});
    command.child.stdin.end(input);
  }
  try {
    return (await command).stdout;
  } catch (error) {
    if (allow.includes(error.code)) return error.stdout;
    throw error;
  }
}

function records(bytes) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).split('\0').filter(Boolean);
}

function deadline(parent) {
  const time = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS);
  return parent ? AbortSignal.any([time, parent]) : time;
}

async function readState(root, signal) {
  const [head, changes] = await Promise.all([
    git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], signal, { allow: [1] }),
    git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'], signal),
  ]);
  return { head: head.toString().trim(), dirty: new Set(records(changes).map((line) => line.slice(3))) };
}

function outside(root, target) {
  const relative = path.relative(root, target);
  return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
}

async function readWorktree(root, name, budget, signal) {
  signal.throwIfAborted();
  const file = path.resolve(root, name);
  if (file === root || outside(root, file)) return undefined;
  try {
    if (outside(root, await fs.realpath(path.dirname(file)))) return undefined;
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) {
      return { kind: 'link', data: await fs.readlink(file, { encoding: 'buffer' }) };
    }
    if (!stat.isFile()) return null;
    const result = { kind: 'file', fingerprint: [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') };
    if (stat.size > MAX_FILE_BYTES || stat.size > budget.bytes) return result;

    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== stat.size || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || offset !== stat.size) {
        return undefined;
      }
      result.data = buffer.subarray(0, offset);
      budget.bytes -= offset;
      return result;
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    return undefined;
  }
}

function pathBatches(paths) {
  const batches = [];
  let batch = [];
  let length = 0;
  for (const name of paths) {
    // Leave room in the Windows command line for quoting and the executable.
    const cost = name.length * 2 + 3;
    if (batch.length && length + cost > 14_000) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(name);
    length += cost;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function readOriginalBlobs(root, head, names, signal) {
  const snapshots = new Map(names.map((name) => [name, null]));
  if (!head || !names.length) return snapshots;
  const wanted = new Set(names);
  const blobs = [];
  let remaining = MAX_SNAPSHOT_BYTES;
  for (const batch of pathBatches(names)) {
    const listing = await git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', '--full-tree', head, '--', ...batch], signal);
    for (const record of records(listing)) {
      const match = /^(\d+) blob ([a-f0-9]+)\s+(\d+)\t([\s\S]+)$/.exec(record);
      if (!match || !wanted.has(match[4])) continue;
      const [, mode, id, length, name] = match;
      const size = Number(length);
      const value = { kind: mode === '120000' ? 'link' : 'file', fromGit: true };
      snapshots.set(name, value);
      if (size > MAX_FILE_BYTES || size > remaining) continue;
      blobs.push({ value, id, size });
      remaining -= size;
    }
  }
  if (!blobs.length) return snapshots;
  const output = await git(root, ['cat-file', '--batch'], signal, {
    input: blobs.map((blob) => blob.id + '\n').join(''),
    maxBuffer: MAX_SNAPSHOT_BYTES + 32 * 1024,
  });
  let offset = 0;
  for (const { value, id, size } of blobs) {
    const headerEnd = output.indexOf(10, offset);
    const end = headerEnd + 1 + size;
    if (headerEnd < 0 || output.toString('ascii', offset, headerEnd) !== id + ' blob ' + size ||
        output[end] !== 10) {
      throw new Error('Invalid Git blob output');
    }
    value.data = output.subarray(headerEnd + 1, end);
    offset = end + 1;
  }
  return snapshots;
}

export async function captureGitBaseline(cwd, parentSignal) {
  const signal = deadline(parentSignal);
  try {
    const directory = await git(cwd, ['rev-parse', '--show-toplevel'], signal);
    const root = await fs.realpath(directory.toString('utf8').replace(/\r?\n$/, ''));
    const state = await readState(root, signal);
    const before = new Map();
    const budget = { bytes: MAX_SNAPSHOT_BYTES };
    for (const name of [...state.dirty].slice(0, MAX_FILES)) {
      before.set(name, await readWorktree(root, name, budget, signal));
    }
    return { root, ...state, before };
  } catch (error) {
    if (error.code === 'ENOENT' || /not a git repository/i.test(String(error.stderr))) return null;
    return { unavailable: true };
  }
}

async function movedHeadPaths(root, before, after, signal) {
  if (before === after) return [];
  const args = before && after
    ? ['diff-tree', '-r', '--name-only', '--no-renames', '-z', '--ignore-submodules=all', before, after, '--']
    : ['ls-tree', '-r', '--name-only', '-z', before || after];
  return records(await git(root, args, signal));
}

function normalizeNewlines(data) {
  if (!data.includes(13) || data.includes(0)) return data;
  return Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

function compareFile(before, after) {
  if (!before || !after) return before || after ? { before, after } : null;
  if (before.data && after.data) {
    if (before.kind === after.kind && before.data.equals(after.data)) return null;
    if (before.fromGit && before.kind === 'file' && after.kind === 'file') {
      after = { ...after, data: normalizeNewlines(after.data) };
      before = { ...before, data: normalizeNewlines(before.data) };
      if (before.data.equals(after.data)) return null;
    }
  } else if (before.kind === after.kind && before.fingerprint && before.fingerprint === after.fingerprint) {
    return null;
  }
  return { before, after };
}

async function lineCounts(dir, changes, signal) {
  const measurable = changes.filter(({ before, after }) => (!before || before.data) && (!after || after.data));
  if (!measurable.length) return;
  await Promise.all(['git-before', 'git-after'].map((name) => fs.mkdir(path.join(dir, name))));
  for (const [index, { before, after }] of measurable.entries()) {
    signal.throwIfAborted();
    if (before) await fs.writeFile(path.join(dir, 'git-before', String(index)), before.data, { mode: 0o600 });
    if (after) await fs.writeFile(path.join(dir, 'git-after', String(index)), after.data, { mode: 0o600 });
  }
  const output = await git(dir, ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-ext-diff',
    '--no-textconv', '--no-renames', '--numstat', '-z', '--', 'git-before', 'git-after'], signal, { allow: [1] });
  const fields = output.toString('utf8').split('\0');
  for (let i = 0; i < fields.length; i++) {
    const stat = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(fields[i]);
    if (!stat) continue;
    let name = stat[3];
    if (!name) {
      const oldName = fields[++i];
      const newName = fields[++i];
      name = newName === '/dev/null' ? oldName : newName;
    }
    const index = Number(path.basename(name || 'invalid'));
    const record = measurable[index];
    if (record && stat[1] !== '-' && stat[2] !== '-') {
      record.added = Number(stat[1]);
      record.deleted = Number(stat[2]);
    }
  }
}

export async function summarizeGitChanges(baseline, dir) {
  if (!baseline || baseline.unavailable) return baseline;
  const { root, head, dirty, before } = baseline;
  const signal = deadline();
  try {
    const after = await readState(root, signal);
    const allNames = new Set([...await movedHeadPaths(root, head, after.head, signal), ...after.dirty, ...dirty]);
    const names = [...allNames].sort((a, b) => Number(dirty.has(a)) - Number(dirty.has(b)) || a.localeCompare(b))
      .slice(0, MAX_FILES);
    const originals = await readOriginalBlobs(root, head, names.filter((name) => !dirty.has(name)), signal);
    const budget = { bytes: MAX_SNAPSHOT_BYTES };
    const changes = [];
    let skipped = allNames.size - names.length;
    for (const name of names) {
      const initial = dirty.has(name) ? before.get(name) : originals.get(name);
      const current = await readWorktree(root, name, budget, signal);
      if (initial === undefined || current === undefined) {
        skipped++;
        continue;
      }
      const edit = compareFile(initial, current);
      if (!edit) continue;
      const kind = !initial ? '新增' : !current ? '删除' : '修改';
      changes.push({ ...edit, name, kind });
    }
    // A failed line count leaves the useful file-level summary intact.
    await lineCounts(dir, changes, signal).catch(() => {});
    return {
      skipped,
      files: changes.map(({ name, kind, added, deleted }) => ({ name, kind, added, deleted })),
    };
  } catch {
    return { unavailable: true };
  }
}
