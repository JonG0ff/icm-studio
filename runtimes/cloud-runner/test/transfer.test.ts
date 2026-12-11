import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTimeout } from '../src/control.js';
import { BucketTransfer, openRegular } from '../src/transfer.js';

const job = { id: randomUUID(), attempts: 1 };
const text = 'synthetic artifact';
const sha256 = createHash('sha256').update(text).digest('hex');
const artifact = { objectKey: 'compute-inputs/' + sha256 + '/input.txt', sha256, bytes: text.length, retention: 'ephemeral' as const };
const signal = new AbortController().signal;
const output = { filename: 'output.txt', retention: 'retained' as const };
let directory: string;

const signed = (objectKey: string, headers = {}, origin = 'https://bucket.example.com') => ({
  objectKey, url: origin + '/test-bucket/' + objectKey +
    '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=' + 'a'.repeat(64),
  expiresIn: 900 as const, headers, warning: null,
});

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'icm-studio-transfer-')); });
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { force: true, recursive: true });
});

describe('signed bucket downloads', () => {
  it('downloads with no bearer or redirects and verifies bytes and SHA-256', async () => {
    const control = { presign: vi.fn().mockResolvedValue(signed(artifact.objectKey)) };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(text));
    const transfer = new BucketTransfer(control, fetcher);
    const file = join(directory, 'input.txt');
    await transfer.download(job, artifact, file, signal);
    expect(await readFile(file, 'utf8')).toEqual(text);
    expect(control.presign).toHaveBeenCalledExactlyOnceWith(job, { method: 'GET', objectKey: artifact.objectKey }, signal);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error', headers: { 'accept-encoding': 'identity' },
    });
  });

  it('rejects unsigned URLs, credentials, nonlocal HTTP, headers and untrusted redirects', async () => {
    const fixture = signed(artifact.objectKey);
    const control = { presign: vi.fn() };
    const fetcher = vi.fn<typeof fetch>();
    const transfer = new BucketTransfer(control, fetcher);
    const file = join(directory, 'file');
    for (const response of [
      { ...fixture, url: fixture.url.split('?')[0] }, { ...fixture, objectKey: 'other' },
      { ...fixture, url: fixture.url + '#fragment' }, signed(artifact.objectKey, {}, 'http://bucket.example.com'),
      signed(artifact.objectKey, {}, 'https://secret@127.0.0.1'),
    ]) {
      control.presign.mockResolvedValueOnce(response);
      await expect(transfer.download(job, artifact, file, signal)).rejects.toThrow('invalid_bucket_url');
    }
    control.presign.mockResolvedValue(signed(artifact.objectKey, { authorization: 'unexpected' }));
    await expect(transfer.download(job, artifact, file, signal)).rejects.toThrow('invalid_bucket_headers');
    expect(fetcher).not.toHaveBeenCalled();
    control.presign.mockResolvedValue(fixture);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(transfer.download(job, artifact, file, signal)).rejects.toThrow('bucket_download_failed');
    fetcher.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(transfer.download(job, artifact, file, signal)).rejects.toThrow('bucket_download_failed');
  });

  it('rejects wrong, truncated and oversized download bodies', async () => {
    const control = { presign: vi.fn().mockResolvedValue(signed(artifact.objectKey, {}, 'http://127.0.0.1:9090')) };
    const fetcher = vi.fn<typeof fetch>();
    const transfer = new BucketTransfer(control, fetcher);
    for (const [body, reason] of [
      [text + '!', 'artifact_size_mismatch'],
      [text.slice(1), 'artifact_digest_mismatch'],
      ['!'.repeat(text.length), 'artifact_digest_mismatch'],
    ] as const) {
      fetcher.mockResolvedValueOnce(new Response(body));
      const path = join(directory, body.length + '-' + reason);
      await expect(transfer.download(job, artifact, path, signal)).rejects.toThrow(reason);
    }
  });
});

describe('signed bucket uploads', () => {
  it('sends the exact signed headers and accepts a conditional replay for server verification', async () => {
    const file = join(directory, 'output.txt');
    await writeFile(file, text);
    const key = `compute-jobs/${job.id}/attempt-1/${sha256}/output.txt`;
    const headers = {
      'content-length': String(text.length), 'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
    };
    const control = { presign: vi.fn().mockResolvedValue(signed(key, headers)) };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      const data = [];
      for await (const chunk of options?.body as unknown as AsyncIterable<Buffer>) data.push(chunk);
      expect(Buffer.concat(data).toString()).toBe(text);
      return new Response(null, { status: 412 });
    });
    const transfer = new BucketTransfer(control, fetcher);
    await expect(transfer.upload(job, output, file, signal)).resolves.toEqual({
      objectKey: key, sha256, bytes: text.length, retention: 'retained',
    });
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'PUT', redirect: 'error', headers });
  });

  it('uploads empty files and maps storage failures without printing upstream data', async () => {
    const file = join(directory, 'output.txt');
    await writeFile(file, '');
    const digest = createHash('sha256').digest('hex');
    const key = `compute-jobs/${job.id}/attempt-1/${digest}/output.txt`;
    const headers = {
      'content-length': '0', 'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from(digest, 'hex').toString('base64'),
    };
    const control = { presign: vi.fn().mockResolvedValue(signed(key, headers)) };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response('upstream detail', { status: 500 }));
    const transfer = new BucketTransfer(control, fetcher);
    await expect(transfer.upload(job, output, file, signal)).resolves.toMatchObject({ bytes: 0 });
    expect(fetcher.mock.calls[0]?.[1]?.body).toEqual(Buffer.alloc(0));
    await expect(transfer.upload(job, output, file, signal)).rejects.toThrow('bucket_upload_failed');
    control.presign.mockResolvedValueOnce(signed(key, { ...headers, 'content-length': '1' }));
    await expect(transfer.upload(job, output, file, signal)).rejects.toThrow('invalid_bucket_headers');
  });

  it('will not open symlinks, directories or oversized files as outputs', async () => {
    const file = join(directory, 'file');
    const link = join(directory, 'link');
    const folder = join(directory, 'folder');
    await writeFile(file, text);
    await symlink(file, link);
    await mkdir(folder);
    await expect(openRegular(link, 100)).rejects.toThrow();
    await expect(openRegular(folder, 100)).rejects.toThrow('invalid_artifact_file');
    await expect(openRegular(file, 1)).rejects.toThrow('invalid_artifact_file');
  });
});

it('releases the request timeout when the operation ends or aborts', async () => {
  vi.useFakeTimers();
  await expect(withTimeout(signal, 5000, async () => 'ready')).resolves.toBe('ready');
  expect(vi.getTimerCount()).toBe(0);
  const stopped = withTimeout(signal, 5000, async (request) => new Promise<boolean>((resolve) => {
    request.addEventListener('abort', () => resolve(request.aborted), { once: true });
  }));
  await vi.advanceTimersByTimeAsync(5000);
  await expect(stopped).resolves.toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
