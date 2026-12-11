import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const token = 'a'.repeat(32);
const workerToken = 'b'.repeat(32);
const workers = [{ id: 'worker', name: 'worker-test', lanes: ['api_container'], token: workerToken }];
const env = {
  DATABASE_URL: 'postgres://database.example.com/fixture',
  LOCAL_COMPUTE_SUBMITTERS_JSON: JSON.stringify([{ id: 'owner-test', role: 'owner', token }]),
  LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify(workers),
  ENDPOINT: 'https://storage.example.com',
  BUCKET: 'phase-one-fixture',
  REGION: 'auto',
  ACCESS_KEY_ID: 'fixture-access',
  SECRET_ACCESS_KEY: 'fixture-secret',
};

describe('control-plane configuration', () => {
  it('defaults to blocked writes and decimal 50/100 GB thresholds', () => {
    const config = loadConfig(env);
    expect(config.policy).toEqual({ enabled: false, softBytes: 50_000_000_000, maxBytes: 100_000_000_000 });
    expect(config.port).toBe(8080);
    expect(config.offpeakPolicy).toEqual({});
    expect(config.s3.forcePathStyle).toBe(false);
    expect(loadConfig({ ...env, MAX_BUCKET_BYTES: '20', LOCAL_COMPUTE_ENABLE_BUCKET_WRITES: 'true',
      LOCAL_COMPUTE_BUCKET_PATH_STYLE: 'true' }).policy).toEqual({ enabled: true, softBytes: 20, maxBytes: 20 });
  });

  it('fails on missing config, bad limits, duplicate credentials and insecure endpoints', () => {
    expect(() => loadConfig({})).toThrow('DATABASE_URL');
    expect(() => loadConfig({ ...env, LOCAL_COMPUTE_WORKERS_JSON: '{' })).toThrow('LOCAL_COMPUTE_WORKERS_JSON');
    expect(() => loadConfig({ ...env, LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{ ...workers[0], token }]) })).toThrow('unique');
    expect(() => loadConfig({ ...env, LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([...workers, { ...workers[0], token: 'c'.repeat(32) }]) })).toThrow('unique');
    expect(() => loadConfig({ ...env, ENDPOINT: 'http://storage.example.com' })).toThrow('ENDPOINT');
    expect(() => loadConfig({ ...env, MAX_BUCKET_BYTES: '10', SOFT_BUCKET_BYTES: '11' })).toThrow('SOFT_BUCKET_BYTES');
    expect(() => loadConfig({ ...env, MAX_BUCKET_BYTES: '10.5' })).toThrow('MAX_BUCKET_BYTES');
    expect(() => loadConfig({ ...env, LOCAL_COMPUTE_ENABLE_BUCKET_WRITES: 'yes' })).toThrow('LOCAL_COMPUTE_ENABLE_BUCKET_WRITES');
  });

  it('validates the optional policy file or JSON variable and rejects conflicting sources', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'compute-policy-'));
    const file = join(directory, 'offpeak.json');
    const policy = {
      fixture: { billing_mode: 'subscription_quota', max_concurrent: 1, max_calls: 2, rolling_window_seconds: 60 },
    };
    await writeFile(file, JSON.stringify(policy));
    try {
      expect(loadConfig({ ...env, LOCAL_COMPUTE_OFFPEAK_POLICY_FILE: file }).offpeakPolicy).toEqual(policy);
      const json = { ...env, LOCAL_COMPUTE_OFFPEAK_POLICY_JSON: JSON.stringify(policy) };
      expect(loadConfig(json).offpeakPolicy).toEqual(policy);
      expect(() => loadConfig({ ...json, LOCAL_COMPUTE_OFFPEAK_POLICY_FILE: file })).toThrow('one off-peak policy source');
      expect(() => loadConfig({ ...env, LOCAL_COMPUTE_OFFPEAK_POLICY_FILE: directory })).toThrow('LOCAL_COMPUTE_OFFPEAK_POLICY_FILE');
      expect(() => loadConfig({ ...env, LOCAL_COMPUTE_OFFPEAK_POLICY_JSON: '[]' })).toThrow('LOCAL_COMPUTE_OFFPEAK_POLICY_JSON');
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('recognizes only valid bearer credentials and keeps secrets off the derived identity', () => {
    const auth = loadConfig(env).authenticate;
    expect(auth(`bearer ${token}`)).toEqual({ type: 'submitter', id: 'owner-test', role: 'owner' });
    expect(auth(`Bearer ${workerToken}`)).toEqual({ type: 'worker', worker: { id: 'worker', name: 'worker-test', lanes: ['api_container'] } });
    expect(auth('Basic fixture')).toBeNull();
    expect(auth(undefined)).toBeNull();
  });
});
