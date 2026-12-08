import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// null is positive evidence of absence. undefined means observation failed.
export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return undefined;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return null;
  }
  const options = { windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 4096 };
  try {
    if (process.platform === 'win32') {
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
        'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const query = 'try { [Diagnostics.Process]::GetProcessById(' + pid +
        ').StartTime.ToUniversalTime().Ticks } catch [ArgumentException] { "gone" } catch { exit 2 }';
      const { stdout } = await exec(executable, ['-NoProfile', '-NonInteractive', '-Command', query], options);
      const value = stdout.trim();
      if (value === 'gone') return null;
      return /^\d{15,20}$/.test(value) ? { pid, birth: 'win:' + value } : undefined;
    }
    if (process.platform === 'linux') {
      const [stat, boot] = await Promise.all([
        fs.readFile('/proc/' + pid + '/stat', 'utf8'),
        fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (fields[0] === 'Z') return null;
      return /^\d+$/.test(fields[19]) ? { pid, birth: 'linux:' + boot.trim() + ':' + fields[19] } : undefined;
    }
    const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      ...options, env: { ...process.env, LC_ALL: 'C' },
    });
    const value = stdout.trim();
    if (!value || /\sZ[^\s]*$/.test(value)) return null;
    return { pid, birth: 'ps:' + value.split(/\s+/).slice(0, 5).join(' ') };
  } catch (error) {
    try { process.kill(pid, 0); } catch (probe) {
      if (probe.code === 'ESRCH') return null;
    }
    return undefined;
  }
}

export async function observeProcess(record) {
  if (!record) return 'absent';
  const actual = await processIdentity(record.pid);
  if (actual === undefined || !record.birth) return 'unknown';
  if (!actual || actual.birth !== record.birth) return 'absent';
  return 'alive';
}
