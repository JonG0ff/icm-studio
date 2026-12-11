import { describe, expect, it } from 'vitest';
import { pruneSettings } from '../src/prune-cli.js';

const env = {
  DATABASE_URL: 'postgres://database.example.com/fixture',
  LOCAL_COMPUTE_SUBMITTERS_JSON: JSON.stringify([{ id: 'owner-test', role: 'owner', token: 'a'.repeat(32) }]),
  LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{ id: 'fixture', name: 'worker-test', lanes: ['api_container'], token: 'b'.repeat(32) }]),
  ENDPOINT: 'https://storage.example.com',
  BUCKET: 'test-fixture',
  REGION: 'auto',
  ACCESS_KEY_ID: 'fixture-access',
  SECRET_ACCESS_KEY: 'fixture-secret',
};

describe('prune options', () => {
  it('defaults to dry run and leaves expiration off until the operator supplies a TTL', () => {
    expect(pruneSettings([], env)).toMatchObject({ apply: false, ttlDays: undefined });
    expect(pruneSettings(['--apply', '--ttl-days', '3'], env)).toMatchObject({ apply: true, ttlDays: 3 });
  });
  it('rejects invalid TTLs, unknown flags, and apply with the upload gate enabled', () => {
    expect(() => pruneSettings(['--ttl-days', '0'], env)).toThrow();
    expect(() => pruneSettings(['--purge-all'], env)).toThrow();
    expect(() => pruneSettings(['--apply'], { ...env, LOCAL_COMPUTE_ENABLE_BUCKET_WRITES: 'true' }))
      .toThrow('Disable bucket writes');
  });
});
