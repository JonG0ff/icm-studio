import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vault } from '../src/storage/vault.js';
import { writePinnedArchive } from '../src/storage/vault-files.js';

const sentinel = '.icm-studio-vault';
const data = Buffer.from('synthetic vault test');
const artifact = { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.byteLength };
const signal = new AbortController().signal;
let mount: string;
let source: string;

beforeEach(async () => {
  mount = await mkdtemp(join(await realpath(tmpdir()), 'vault-test-'));
  source = join(mount, 'source');
  await writeFile(source, data);
  await writeFile(join(mount, sentinel), '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(mount, { recursive: true, force: true });
});

async function request(kind: 'raw' | 'outputs' = 'raw') {
  const { dev, ino } = await lstat(mount);
  return { dev, ino, kind, artifact, source };
}

describe('pinned archive writes', () => {
  it('creates and verifies the content-addressed copy, leaving an existing valid file in place', async () => {
    const job = await request();
    const destination = join(mount, 'icm-vault', 'raw', artifact.sha256);
    await writePinnedArchive(mount, job, signal);
    const { ino } = await lstat(destination);
    expect(await readFile(destination)).toEqual(data);
    await writePinnedArchive(mount, job, signal);
    expect((await lstat(destination)).ino).toBe(ino);
    expect(await readdir(join(mount, 'icm-vault', 'raw'))).toEqual([artifact.sha256]);
  });

  it('rejects mismatched directory identity before creating any files', async () => {
    const job = await request();
    await expect(writePinnedArchive(mount, { ...job, dev: job.dev + 1 }, signal))
      .rejects.toThrow('archive_drive_unavailable');
    expect(await readdir(mount)).toEqual([sentinel, 'source']);
  });

  it('refuses a missing sentinel or a symlink off the verified mount', async () => {
    const job = await request();
    await rm(join(mount, sentinel));
    await expect(writePinnedArchive(mount, job, signal)).rejects.toThrow();
    await writeFile(join(mount, sentinel), '');
    const target = join(mount, 'elsewhere');
    await mkdir(target);
    await symlink(target, join(mount, 'icm-vault'));
    await expect(writePinnedArchive(mount, job, signal)).rejects.toThrow('archive_drive_unavailable');
    expect(await readdir(target)).toEqual([]);
  });

  it('keeps corrupt archive entries intact and removes incomplete temp files on hash mismatch', async () => {
    const job = await request('outputs');
    await writeFile(source, Buffer.alloc(artifact.bytes));
    await expect(writePinnedArchive(mount, job, signal)).rejects.toThrow('archive_hash_mismatch');
    const outputs = join(mount, 'icm-vault', 'outputs');
    expect(await readdir(outputs)).toEqual([]);
    const corrupt = join(outputs, artifact.sha256);
    await writeFile(corrupt, Buffer.alloc(artifact.bytes));
    await writeFile(source, data);
    await expect(writePinnedArchive(mount, job, signal)).rejects.toThrow('archive_hash_mismatch');
    expect(await readFile(corrupt)).toEqual(Buffer.alloc(artifact.bytes));
  });

  it('does not open a symlink source or start a canceled archive', async () => {
    const job = await request();
    const alias = join(mount, 'alias');
    await symlink(source, alias);
    await expect(writePinnedArchive(mount, { ...job, source: alias }, signal)).rejects.toThrow();
    await expect(writePinnedArchive(mount, job, AbortSignal.abort())).rejects.toThrow();
    expect(await readdir(join(mount, 'icm-vault', 'raw'))).toEqual([]);
  });
});

describe('vault file index', () => {
  it('fails closed for an internal SSD directory regardless of sentinel presence', async () => {
    const vault = new Vault(mount);
    await expect(vault.verifyMounted()).rejects.toThrow('archive_drive_unavailable');
    await expect(vault.archive(source, artifact, 'raw', signal)).rejects.toThrow('archive_drive_unavailable');
    expect(await vault.lookup(artifact, 'raw', signal)).toBeUndefined();
    expect(await readdir(mount)).toEqual([sentinel, 'source']);
  });

  it('checks file contents, device identity, path safety, and cancellation before accepting a hit', async () => {
    const probe = vi.fn(async () => true);
    const vault = new Vault(mount, probe);
    expect(await vault.lookup(artifact, 'raw', signal)).toBeUndefined();
    await writePinnedArchive(mount, await request(), signal);
    const file = join(mount, 'icm-vault', 'raw', artifact.sha256);
    expect(await vault.lookup(artifact, 'raw', signal)).toBe(file);
    probe.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await vault.lookup(artifact, 'raw', signal)).toBeUndefined();
    await writeFile(file, Buffer.alloc(artifact.bytes));
    expect(await vault.lookup(artifact, 'raw', signal)).toBeUndefined();
    await expect(vault.lookup(artifact, 'raw', AbortSignal.abort())).rejects.toThrow();
    await expect(vault.lookup({ ...artifact, sha256: '../elsewhere' }, 'raw', signal)).rejects.toThrow();
  });

  it('pins each writer to the verified mount and rechecks it after the writer exits', async () => {
    vi.stubEnv('ICM_WORKER_TOKEN', 'synthetic-test-marker');
    const fixture = fileURLToPath(new URL('./vault-writer.fixture.cjs', import.meta.url));
    const probe = vi.fn(async () => true);
    const vault = new Vault(mount, probe, fixture);
    await expect(vault.archive(source, artifact, 'raw', signal))
      .resolves.toBe(join(mount, 'icm-vault', 'raw', artifact.sha256));
    probe.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(vault.archive(source, artifact, 'raw', signal)).rejects.toThrow('archive_drive_unavailable');
    await expect(vault.archive('relative', artifact, 'raw', signal)).rejects.toThrow('archive_source_invalid');
  });

  it('honors cancellation and fails when the writer process cannot launch', async () => {
    const fixture = fileURLToPath(new URL('./vault-writer.fixture.cjs', import.meta.url));
    const vault = new Vault(mount, async () => true, fixture);
    const controller = new AbortController();
    const copy = vault.archive(source, artifact, 'outputs', controller.signal);
    controller.abort();
    await expect(copy).rejects.toThrow();
    await expect(new Vault(mount, async () => true, source).archive(source, artifact, 'raw', signal))
      .rejects.toThrow('archive_verification_failed');
  });
});
