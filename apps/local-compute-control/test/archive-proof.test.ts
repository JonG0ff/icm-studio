import { expect, it } from 'vitest';
import { claimSchema, completeSchema, enqueueSchema, type Worker } from '../src/contracts.js';
import { Queue } from '../src/queue.js';
import { postgresTestDatabase } from './test-db.js';

const db = postgresTestDatabase();
const worker: Worker = { id: 'archive-test', name: 'archive-test', lanes: ['native_media'] };
const hash = '7'.repeat(64);

it('records verified input and output archives atomically with successful completion', async () => {
  const queue = new Queue(db.pool);
  const inputKey = `compute-inputs/${hash}/source.txt`;
  const artifact = { sha256: hash, bytes: 20, retention: 'ephemeral' };
  const job = await queue.enqueue(enqueueSchema.parse({
    kind: 'archive-test', lane: 'native_media', inputs: [{ ...artifact, objectKey: inputKey }],
  }));
  await expect(queue.claim(worker, claimSchema.parse({ mode: 'idle', openLanes: worker.lanes, archiveDriveMounted: true })))
    .resolves.toMatchObject({ id: job.id });
  const outputKey = `compute-jobs/${job.id}/attempt-1/${hash}/result.txt`;
  const outputs = [{ ...artifact, objectKey: outputKey }];
  const completion = { attempt: 1, status: 'completed', outputs };
  await expect(queue.complete(worker, job.id, completeSchema.parse(completion)))
    .rejects.toMatchObject({ code: 'archive_manifest_incomplete' });
  const archives = [
    { objectKey: inputKey, direction: 'input', path: '/Volumes/Test/icm-vault/raw/' + hash },
    { objectKey: outputKey, direction: 'output', path: '/Volumes/Test/icm-vault/outputs/' + hash },
  ];
  const mismatched = [{ ...archives[0], path: '/Volumes/Test/icm-vault/raw/' + '0'.repeat(64) }, archives[1]];
  await expect(queue.complete(worker, job.id, completeSchema.parse({ ...completion, archives: mismatched })))
    .rejects.toMatchObject({ code: 'invalid_archive_manifest' });
  await expect(queue.inspect(job.id)).resolves.toMatchObject({ job: { status: 'running' }, artifacts: [{ archive_verified_at: null }] });
  await expect(queue.complete(worker, job.id, completeSchema.parse({ ...completion, archives })))
    .resolves.toMatchObject({ status: 'completed' });
  await expect(queue.inspect(job.id)).resolves.toMatchObject({
    artifacts: archives.map(({ objectKey, path }) => ({
      object_key: objectKey, archived_local_path: path, archive_verified_at: expect.any(String),
    })),
  });
});
