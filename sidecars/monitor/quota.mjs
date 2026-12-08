import { readCodexQuota as readSharedQuota, readQuotaGate } from '../../scripts/quota-guard.mjs';

export async function readCodexQuota(version) {
  const [quota, gate] = await Promise.all([
    readSharedQuota(version),
    readQuotaGate({ includeWaiters: true }),
  ]);
  return { ...quota, gate };
}
