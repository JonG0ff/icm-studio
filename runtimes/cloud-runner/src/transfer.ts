import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { isLoopback } from './config.js';
import { maxArtifactBytes, type Artifact, type Lease, type Output, type Presign } from './contracts.js';
import { withTimeout, type ControlClient } from './control.js';

function signedUrl(signed: Presign, key: string) {
  const url = new URL(signed.url);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) ||
      url.username || url.password || url.hash || signed.objectKey !== key || !url.pathname.endsWith('/' + key) ||
      url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
      !/^[a-f0-9]{64}$/.test(url.searchParams.get('X-Amz-Signature') ?? '')) throw Error('invalid_bucket_url');
  return url;
}

export async function openRegular(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes || info.nlink !== 1) throw Error('invalid_artifact_file');
    return { file, bytes: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export class BucketTransfer {
  constructor(private readonly control: Pick<ControlClient, 'presign'>, private readonly fetcher = fetch) {}

  async download(job: Lease, artifact: Artifact, path: string, signal: AbortSignal) {
    const signed = await this.control.presign(job, { method: 'GET', objectKey: artifact.objectKey }, signal);
    const url = signedUrl(signed, artifact.objectKey);
    if (Object.keys(signed.headers).length) throw Error('invalid_bucket_headers');
    await withTimeout(signal, 900_000, async (transferSignal) => {
      const response = await this.fetcher(url, {
        headers: { 'accept-encoding': 'identity' }, redirect: 'error', credentials: 'omit', signal: transferSignal,
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw Error('bucket_download_failed');
      }
      let bytes = 0;
      const hash = createHash('sha256');
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > artifact.bytes) callback(Error('artifact_size_mismatch'));
          else {
            hash.update(chunk);
            callback(null, chunk);
          }
        },
      });
      await pipeline(Readable.fromWeb(response.body as ReadableStream), verify,
        createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: transferSignal });
      if (bytes !== artifact.bytes || hash.digest('hex') !== artifact.sha256) throw Error('artifact_digest_mismatch');
    });
  }

  async upload(job: Lease, output: Output, path: string, signal: AbortSignal): Promise<Artifact> {
    const { file, bytes } = await openRegular(path, maxArtifactBytes);
    try {
      const hash = createHash('sha256');
      const stream = () => file.createReadStream({ start: 0, end: bytes - 1, autoClose: false, signal });
      if (bytes) {
        for await (const chunk of stream()) hash.update(chunk);
      }
      const sha256 = hash.digest('hex');
      const signed = await this.control.presign(job, { ...output, method: 'PUT', bytes, sha256 }, signal);
      const key = `compute-jobs/${job.id}/attempt-${job.attempts}/${sha256}/${output.filename}`;
      const url = signedUrl(signed, key);
      const headers = {
        'content-length': String(bytes),
        'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
        'if-none-match': '*',
      };
      if (Object.keys(signed.headers).length !== 3 ||
          Object.entries(headers).some(([name, value]) => signed.headers[name] !== value)) throw Error('invalid_bucket_headers');
      const body = bytes ? stream() : Buffer.alloc(0);
      try {
        await withTimeout(signal, 900_000, async (transferSignal) => {
          const options = { method: 'PUT', headers, body: body as unknown as BodyInit, duplex: 'half' };
          const response = await this.fetcher(url, { ...options, redirect: 'error', credentials: 'omit', signal: transferSignal });
          await response.body?.cancel().catch(() => {});
          // Completion verifies the reserved length and checksum if a previous conditional PUT won.
          if (!response.ok && response.status !== 412) throw Error('bucket_upload_failed');
        });
      } finally {
        if (body instanceof Readable) body.destroy();
      }
      return { objectKey: key, bytes, sha256, retention: output.retention };
    } finally {
      await file.close();
    }
  }
}
