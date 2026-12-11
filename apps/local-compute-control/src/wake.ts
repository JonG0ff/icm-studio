import type { WakeableKind } from './queue.js';

type WakeTarget = { id: string; wakeUrl: string; token: string };

export async function wakeRunners(
  workers: readonly WakeTarget[],
  kinds: readonly WakeableKind[],
  reportFailure: (workerId: string, status: number | null) => void,
) {
  const eligible = new Set(kinds.map(({ workerId }) => workerId));
  await Promise.all(workers.filter(({ id }) => eligible.has(id)).map(async ({ id, wakeUrl, token }) => {
    let status: number | null;
    try {
      const response = await fetch(wakeUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      void response.body?.cancel().catch(() => {});
      if (response.ok) return;
      status = response.status;
    } catch {
      status = null;
    }
    reportFailure(id, status);
  }));
}
