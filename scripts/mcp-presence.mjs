import fs from 'node:fs/promises';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { activityDir, checkDirectory } from './session-activity.mjs';
import { observeProcess, processIdentity } from './process-identity.mjs';

const FILE = /^mcp-\d+\.json$/;
let announcing;
let cached;
let reading;
let expiresAt = 0;

function directory() {
  return path.join(activityDir(), 'mcp');
}

export function announceMcpInitialization(version) {
  if (announcing) return;
  announcing = (async () => {
    const identity = await processIdentity(process.pid);
    if (!identity) return;
    await checkDirectory(activityDir(), true);
    await checkDirectory(directory(), true);
    const filename = path.join(directory(), 'mcp-' + process.pid + '.json');
    process.once('exit', () => { try { rmSync(filename, { force: true }); } catch {} });
    await fs.writeFile(filename, JSON.stringify({ identity, version, observedAt: Date.now() }), { mode: 0o600 });
  })().catch(() => {});
}

async function findInitialized() {
  try {
    await checkDirectory(activityDir(), false);
    await checkDirectory(directory(), false);
    const names = (await fs.readdir(directory(), { withFileTypes: true }))
      .filter((file) => file.isFile() && FILE.test(file.name)).map((file) => file.name);
    const candidates = [];
    for (const name of names.slice(-32)) {
      const filename = path.join(directory(), name);
      try {
        if ((await fs.lstat(filename)).size > 8192) continue;
        const entry = JSON.parse(await fs.readFile(filename, 'utf8'));
        if (Number.isSafeInteger(entry.identity?.pid) && entry.identity.pid > 0 &&
            name === 'mcp-' + entry.identity.pid + '.json' && typeof entry.version === 'string') candidates.push(entry);
      } catch {}
    }
    candidates.sort((a, b) => b.observedAt - a.observedAt);
    for (const candidate of candidates.slice(0, 6)) {
      if (await observeProcess(candidate.identity) === 'alive') {
        return { initialized: true, version: candidate.version, observedAt: candidate.observedAt };
      }
    }
  } catch {}
  return { initialized: false };
}

export async function readMcpPresence() {
  if (cached && Date.now() < expiresAt) return cached;
  reading ??= findInitialized().then((value) => {
    cached = value;
    expiresAt = Date.now() + (value.initialized ? 12000 : 3500);
    return value;
  }).finally(() => { reading = undefined; });
  return reading;
}
