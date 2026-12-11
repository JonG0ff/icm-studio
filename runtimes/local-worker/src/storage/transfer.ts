import { Readable } from 'node:stream';
import { stageVerified, openRegular } from './files.js';
import { bucketOriginSchema, type Artifact, type Lease, type Presign } from './manifest.js';

type Get = { method: 'GET'; objectKey: string };
export type UploadRequest = Omit<Artifact, 'objectKey'> & { method: 'PUT'; filename: string };
type Presigner = { presign(lease: Lease, request: Get | UploadRequest, signal: AbortSignal): Promise<Presign> };

export class BucketTransfer {
  private readonly origin: string | undefined;

  constructor(private readonly control: Presigner, origin: string | undefined,
    private readonly log: (event: string) => void, private readonly fetcher = fetch) {
    this.origin = origin ? new URL(bucketOriginSchema.parse(origin)).origin : undefined;
  }

  private validateUrl(signed: Presign, key: string) {
    const url = new URL(signed.url);
    if (url.origin !== this.origin || url.username || url.password || url.hash ||
      url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
      !/^[a-f0-9]{64}$/.test(url.searchParams.get('X-Amz-Signature') ?? '') ||
      signed.objectKey !== key || !url.pathname.endsWith('/' + key)) throw new Error('invalid_bucket_url');
    if (signed.warning) this.log(signed.warning);
    return url;
  }

  private async fetch(url: URL, options: RequestInit, signal: AbortSignal) {
    return this.fetcher(url, {
      ...options, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(900_000)]),
    }).catch(() => { throw new Error('bucket_transfer_failed'); });
  }

  async download(lease: Lease, artifact: Artifact, tmp: string, destination: string, signal: AbortSignal) {
    const signed = await this.control.presign(lease, { method: 'GET', objectKey: artifact.objectKey }, signal);
    const url = this.validateUrl(signed, artifact.objectKey);
    if (Object.keys(signed.headers).length) throw new Error('invalid_bucket_headers');
    const response = await this.fetch(url, { method: 'GET', headers: { 'accept-encoding': 'identity' } }, signal);
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error('bucket_download_failed');
    }
    await stageVerified(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), tmp, destination, artifact, signal);
  }

  async upload(lease: Lease, path: string, request: UploadRequest, signal: AbortSignal): Promise<Artifact> {
    const { filename, sha256, bytes, retention } = request;
    const signed = await this.control.presign(lease, request, signal);
    const objectKey = `compute-jobs/${lease.id}/attempt-${lease.attempts}/${sha256}/${filename}`;
    const url = this.validateUrl(signed, objectKey);
    const headers = {
      'content-length': String(bytes),
      'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
      'if-none-match': '*',
    };
    if (Object.keys(signed.headers).length !== 3 ||
      Object.entries(headers).some(([name, value]) => signed.headers[name] !== value)) throw new Error('invalid_bucket_headers');

    const opened = await openRegular(path);
    try {
      if (opened.bytes !== bytes) throw new Error('artifact_size_mismatch');
      const body = bytes ? opened.file.createReadStream({ autoClose: false, end: bytes - 1 }) : Buffer.alloc(0);
      const options = { method: 'PUT', headers, body: body as unknown as BodyInit, duplex: 'half' };
      try {
        const response = await this.fetch(url, options, signal);
        await response.body?.cancel().catch(() => {});
        // A retried conditional PUT may already exist. Completion verifies the reserved SHA-256 and size by HEAD.
        if (!response.ok && response.status !== 412) throw new Error('bucket_upload_failed');
      } finally {
        if (body instanceof Readable) body.destroy();
      }
    } finally {
      await opened.file.close();
    }
    return { objectKey, sha256, bytes, retention };
  }
}
