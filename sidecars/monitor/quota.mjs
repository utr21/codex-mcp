import { readCodexQuota as readSharedQuota, readQuotaGate } from '../../scripts/quota-guard.mjs';

export async function readCodexQuota(version, options) {
  const quota = await readSharedQuota(version, options);
  const gate = await readQuotaGate();
  if (!options?.force && quota.status === 'ok' && gate.windows.length && gate.updatedAt > quota.checkedAt) {
    return { status: 'ok', windows: gate.windows, checkedAt: gate.updatedAt, gate };
  }
  return { ...quota, gate };
}
