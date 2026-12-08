import { readQuotaGate, readQuotaStatus, refreshCodexQuota } from '../../scripts/quota-guard.mjs';

export async function readCodexQuota(version, options) {
  if (!options?.force) return readQuotaStatus();
  const quota = await refreshCodexQuota(version);
  const gate = await readQuotaGate();
  return { ...quota, gate };
}
