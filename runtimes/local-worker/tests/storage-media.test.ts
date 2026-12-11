import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JobMedia } from '../src/storage/media.js';
import { BucketTransfer } from '../src/storage/transfer.js';

const origin = 'https://bucket.example.com';
const data = Buffer.from('synthetic media');
const sha256 = createHash('sha256').update(data).digest('hex');
const input = { objectKey: 'compute-inputs/' + sha256 + '/in.dat', sha256, bytes: data.length, retention: 'ephemeral' } as const;
const lease = { id: '1b5b6417-dbd4-416d-a6df-20e70244444d', attempts: 1 };
const outputKey = 'compute-jobs/' + lease.id + '/attempt-1/' + sha256 + '/out.dat';
const website = (key = input.objectKey, host = origin) =>
  host + '/' + key + '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=' + 'a'.repeat(64);
const signal = new AbortController().signal;
let root: string;

beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'worker-media-'))); });
afterEach(() => rm(root, { recursive: true, force: true }));

function fixture() {
  const headers = { 'content-length': String(data.length), 'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'), 'if-none-match': '*' };
  const presign = vi.fn().mockImplementation(async (_job, request) =>
    request.method === 'GET' ? { url: website(), objectKey: input.objectKey, expiresIn: 900, headers: {}, warning: null } :
      { url: website(outputKey), objectKey: outputKey, expiresIn: 900, headers, warning: 'bucket_soft_limit' });
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, request) => {
    if (request?.method === 'GET') return new Response(data);
    expect(await new Response(request?.body).arrayBuffer()).toEqual(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    expect(request?.headers).toEqual(headers);
    return new Response(null, { status: 200 });
  });
  const vault = { verifyMounted: vi.fn().mockResolvedValue(undefined), lookup: vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue('/Volumes/example/icm-vault/raw/' + sha256) };
  const log = vi.fn();
  const transfer = new BucketTransfer({ presign }, origin, log, fetcher);
  const media = new JobMedia(join(root, 'scratch'), join(root, 'cache'), transfer, vault);
  const job = { ...lease, input_keys_json: [input.objectKey], input_artifacts: [input], requires_archive_drive: false };
  return { media, transfer, job, presign, fetcher, vault, log };
}

it('transfers directly, verifies and caches input, and signs only designated output', async () => {
  const { media, job, presign, fetcher, log } = fixture();
  const run = async (directory: string) => {
    expect(await readFile(join(directory, 'in', 'in.dat'))).toEqual(data);
    await writeFile(join(directory, 'out', 'out.dat'), data);
    return 'completed' as const;
  };
  const result = await media.run(job, [{ filename: 'out.dat', retention: 'ephemeral' }], signal, run);
  expect(result.outputs).toEqual([{ ...input, objectKey: 'compute-jobs/' + lease.id + '/attempt-1/' + sha256 + '/out.dat' }]);
  expect(fetcher).toHaveBeenCalledWith(new URL(website()), expect.objectContaining({ method: 'GET', redirect: 'error' }));
  expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ 'accept-encoding': 'identity' });
  expect(log).toHaveBeenCalledWith('bucket_soft_limit');
  await media.run(job, [], signal, run);
  expect(presign).toHaveBeenCalledTimes(2);
  expect(await readdir(join(root, 'scratch'))).toEqual([]);
});

it('rejects unexpected origins, bad checksum and oversized responses before use', async () => {
  const { media, job, presign, fetcher } = fixture();
  const run = vi.fn();
  presign.mockResolvedValueOnce({ url: website(input.objectKey, 'https://worker.example.com'), objectKey: input.objectKey, expiresIn: 900, headers: {}, warning: null });
  await expect(media.run(job, [], signal, run)).rejects.toThrow('invalid_bucket_url');
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(new Response(Buffer.alloc(data.length)));
  await expect(media.run(job, [], signal, run)).rejects.toThrow('artifact_checksum_mismatch');
  fetcher.mockResolvedValueOnce(new Response(Buffer.alloc(data.length + 1)));
  await expect(media.run(job, [], signal, run)).rejects.toThrow('artifact_size_mismatch');
  expect(run).not.toHaveBeenCalled();
});

it('touches neither the bucket nor scratch for an absent vault and uses verified vault hits', async () => {
  const { media, job, presign, vault } = fixture();
  job.requires_archive_drive = true;
  vault.verifyMounted.mockRejectedValueOnce(new Error('archive_drive_unavailable'));
  const run = vi.fn().mockResolvedValue('completed');
  await expect(media.run(job, [], signal, run)).rejects.toThrow('archive_drive_unavailable');
  expect(presign).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  const source = join(root, 'vault-fixture');
  await writeFile(source, data);
  vault.lookup.mockResolvedValue(source);
  const result = await media.run(job, [], signal, async (directory) => {
    expect(await readFile(join(directory, 'in', 'in.dat'))).toEqual(data);
    return 'completed';
  });
  expect(result.archives).toEqual([{ objectKey: input.objectKey, direction: 'input', path: '/Volumes/example/icm-vault/raw/' + sha256 }]);
  expect(presign).not.toHaveBeenCalled();
});

it('rejects missing manifests, input name collisions, and output symlinks', async () => {
  const { media, job, presign } = fixture();
  const run = vi.fn();
  await expect(media.run({ ...job, input_artifacts: [] }, [], signal, run)).rejects.toThrow('invalid_input_manifest');
  const collision = { ...input, sha256: '0'.repeat(64), objectKey: 'compute-inputs/' + '0'.repeat(64) + '/in.dat' } as typeof input;
  await expect(media.run({ ...job, input_artifacts: [input, collision], input_keys_json: [input.objectKey, collision.objectKey] },
    [], signal, run)).rejects.toThrow('invalid_input_manifest');
  expect(presign).not.toHaveBeenCalled();
  await expect(media.run({ ...job, input_artifacts: [], input_keys_json: [] }, [{ filename: 'out.dat', retention: 'retained' }], signal,
    async (directory) => {
      const { symlink } = await import('node:fs/promises');
      await symlink(join(root, 'somewhere'), join(directory, 'out', 'out.dat'));
      return 'completed';
    })).rejects.toThrow();
  expect(presign).not.toHaveBeenCalled();
});

it('refuses a bucket error and unrelated signed object before forwarding bytes', async () => {
  const { media, job, presign, fetcher } = fixture();
  const run = vi.fn();
  presign.mockResolvedValueOnce({ url: website(outputKey), objectKey: input.objectKey, expiresIn: 900, headers: {}, warning: null });
  await expect(media.run(job, [], signal, run)).rejects.toThrow('invalid_bucket_url');
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(new Response('private bucket response', { status: 403 }));
  await expect(media.run(job, [], signal, run)).rejects.toThrow('bucket_download_failed');
  fetcher.mockRejectedValueOnce(new Error('private transport details'));
  await expect(media.run(job, [], signal, run)).rejects.toThrow('bucket_transfer_failed');
  expect(run).not.toHaveBeenCalled();
});

it('sends an upload only with the exact signed headers and accepts an idempotent retry', async () => {
  const { transfer, presign, fetcher } = fixture();
  const source = join(root, 'upload.dat');
  await writeFile(source, data);
  const request = { method: 'PUT', filename: 'out.dat', sha256, bytes: data.length, retention: 'ephemeral' } as const;
  const signed = await presign(lease, request);
  presign.mockResolvedValueOnce({ ...signed, headers: { ...signed.headers, authorization: 'invalid' } });
  await expect(transfer.upload(lease, source, request, signal)).rejects.toThrow('invalid_bucket_headers');
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await expect(transfer.upload(lease, source, request, signal)).resolves.toMatchObject({ objectKey: outputKey });
  fetcher.mockResolvedValueOnce(new Response('private error', { status: 403 }));
  await expect(transfer.upload(lease, source, request, signal)).rejects.toThrow('bucket_upload_failed');
});

it('repairs a corrupt cache slot and skips downloads on the following hit', async () => {
  const { media, job, presign } = fixture();
  const run = vi.fn().mockResolvedValue('completed');
  await media.run(job, [], signal, run);
  const cache = join(root, 'cache');
  const [name] = await readdir(cache);
  await writeFile(join(cache, name!), Buffer.alloc(data.length));
  await media.run(job, [], signal, run);
  await media.run(job, [], signal, run);
  expect(presign).toHaveBeenCalledTimes(2);
});
