import { claimResponse, completeResponse, heartbeatResponse, presignResponse,
  type Artifact, type Completion, type Lane, type Lease,
} from './contracts.js';

type StorageRequest = { method: 'GET'; objectKey: string } |
  (Omit<Artifact, 'objectKey'> & { method: 'PUT'; filename: string });

export async function withTimeout<T>(signal: AbortSignal, time: number, run: (signal: AbortSignal) => Promise<T>) {
  const timeout = new AbortController();
  const handle = setTimeout(() => timeout.abort(), time);
  try {
    return await run(AbortSignal.any([signal, timeout.signal]));
  } finally {
    clearTimeout(handle);
  }
}

export class ControlClient {
  constructor(private readonly origin: string, private readonly token: string, private readonly fetcher = fetch) {}

  private post(path: string, payload: object, signal: AbortSignal): Promise<unknown> {
    return withTimeout(signal, 15_000, async (requestSignal) => {
      const response = await this.fetcher(this.origin + path, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Error('control_request_failed');
      }
      return response.json();
    });
  }

  async claim(lane: Lane, signal: AbortSignal) {
    const response = await this.post('/api/workers/claim',
      { mode: 'active', openLanes: [lane], archiveDriveMounted: false }, signal);
    return claimResponse.parse(response).job;
  }

  async heartbeat(job: Lease, signal: AbortSignal) {
    const response = await this.post('/api/workers/heartbeat', {
      mode: 'active', leases: [{ jobId: job.id, attempt: job.attempts }],
    }, signal);
    return heartbeatResponse.parse(response).renewedJobIds.includes(job.id);
  }

  async presign(job: Lease, request: StorageRequest, signal: AbortSignal) {
    return presignResponse.parse(await this.post('/api/storage/presign',
      { ...request, jobId: job.id, attempt: job.attempts }, signal));
  }

  async complete(job: Lease, complete: Completion, signal: AbortSignal) {
    const response = await this.post('/api/jobs/' + job.id + '/complete', { ...complete, attempt: job.attempts }, signal);
    if (completeResponse.parse(response).id !== job.id) throw Error('control_completion_mismatch');
  }
}
