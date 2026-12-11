import { z } from 'zod';
import { CONTAINER_INPUT_LIMIT } from '../lanes/recipes.js';
import { artifactSchema, presignSchema, type Archive, type Artifact, type Lease } from '../storage/manifest.js';
import type { UploadRequest } from '../storage/transfer.js';
import type { Lane, Mode } from '../governor/interface.js';

const laneSchema = z.enum(['api_container', 'browser_container', 'native_media']);
const idSchema = z.uuid();
const attemptSchema = z.number().int().min(1).max(10);
const completionStatus = z.enum(['completed', 'needs_review', 'failed']);
const claimResponse = z.object({
  job: z.object({
    id: idSchema,
    lane: laneSchema,
    status: z.literal('running'),
    attempts: attemptSchema,
    requires_archive_drive: z.boolean(),
    offpeak_only: z.boolean(),
    offpeak_authorized: z.boolean().optional(),
    idle_only: z.boolean().optional(),
    input_keys_json: z.array(z.string()).max(100),
    input_artifacts: z.array(artifactSchema).max(100).optional(),
    payload_json: z.record(z.string(), z.json()),
    lease_expires_at: z.iso.datetime(),
  }).nullable(),
});

export type ClaimedJob = NonNullable<z.infer<typeof claimResponse>['job']>;
export type Completion = { status: z.infer<typeof completionStatus>; errorSummary?: string; outputs?: Artifact[]; archives?: Archive[] };
export type ClaimRequest = {
  mode: Mode;
  openLanes: readonly Lane[];
  archiveDriveMounted: boolean;
  offpeakProviders: readonly string[];
};
export type Heartbeat = { mode: Mode; leases: Array<{ jobId: string; attempt: number }> };

export class ControlError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

const originSchema = z.url().transform((value) => new URL(value)).refine((url) =>
  url.protocol === 'https:' && !url.username && !url.password && url.href === url.origin + '/');
export const workerTokenSchema = z.string().regex(/^[A-Za-z0-9_~.+/=-]{32,256}$/);
const MAX_RESPONSE_BYTES = 256 * 1024;

// Job responses can carry a full payload plus row and artifact metadata.
const MAX_JOB_RESPONSE_BYTES = CONTAINER_INPUT_LIMIT + 128 * 1024;

async function readResponse(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ControlError('invalid_control_response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new ControlError('invalid_control_response');
  } finally {
    reader.releaseLock();
  }
}

export class ControlClient {
  private readonly origin: URL;

  constructor(url: string, private readonly token: string, private readonly fetcher = fetch) {
    const origin = originSchema.safeParse(url);
    if (!origin.success || !workerTokenSchema.safeParse(token).success) throw new ControlError('invalid_control_config');
    this.origin = origin.data;
  }

  private async post<T>(route: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal,
    maxResponseBytes = MAX_RESPONSE_BYTES): Promise<T> {
    const timeout = AbortSignal.timeout(8_000);
    const response = await this.fetcher(new URL(route, this.origin), {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    }).catch(() => { throw new ControlError('control_unreachable'); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ControlError('control_http_error', response.status);
    }
    const result = schema.safeParse(await readResponse(response, maxResponseBytes));
    if (!result.success) throw new ControlError('invalid_control_response');
    return result.data;
  }

  async claim(request: ClaimRequest, signal?: AbortSignal) {
    return (await this.post('/api/workers/claim', request, claimResponse, signal, MAX_JOB_RESPONSE_BYTES)).job;
  }

  async heartbeat(request: Heartbeat) {
    const schema = z.object({ renewedJobIds: z.array(idSchema).max(64) });
    return (await this.post('/api/workers/heartbeat', request, schema)).renewedJobIds;
  }

  async presign(lease: Lease, request: UploadRequest | { method: 'GET'; objectKey: string },
    signal: AbortSignal) {
    return this.post('/api/storage/presign', {
      jobId: idSchema.parse(lease.id), attempt: attemptSchema.parse(lease.attempts), ...request,
    }, presignSchema, signal);
  }

  async complete(job: Pick<ClaimedJob, 'id' | 'attempts'>, result: Completion, signal?: AbortSignal) {
    const id = idSchema.parse(job.id);
    const schema = z.object({ id: z.literal(id), status: z.literal(result.status) });
    await this.post('/api/jobs/' + id + '/complete', {
      attempt: job.attempts, ...result, outputs: result.outputs ?? [],
    }, schema, signal, MAX_JOB_RESPONSE_BYTES);
  }
}
