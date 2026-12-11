import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ControlClient } from '../src/control.js';
import type { Artifact } from '../src/contracts.js';
import { runRecipe } from '../src/recipe.js';
import { Runner } from '../src/runner.js';
import { createServer } from '../src/server.js';

const token = 'fixture-runner-' + 'x'.repeat(24);
const env = {
  CONTROL_URL: 'https://control.example.com',
  WORKER_TOKEN: token,
  RECIPE_COMMAND: '["node","/app/recipe.mjs"]',
};
const job = {
  id: randomUUID(), attempts: 1, lease_expires_at: '2099-01-01T00:00:00Z',
  lane: 'api_container' as const, requires_archive_drive: false, offpeak_only: false,
  offpeak_authorized: false, input_keys_json: [], input_artifacts: [], payload_json: {},
};
const result = {
  status: 'ok', data: {}, needs_judgment: null, evidence: [], usage: null, error: null,
};
const completion = { status: 'completed' as const, outputs: [] };
const recipeOptions = { command: env.RECIPE_COMMAND, defaults: {}, timeoutMs: 2000 };
const logger = vi.fn();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  logger.mockClear();
});

describe('runner configuration', () => {
  it('sets defaults and validates origin, token, argv, lane, port, timeout and JSON input', () => {
    expect(loadConfig(env)).toMatchObject({
      controlUrl: env.CONTROL_URL, workerToken: token, command: ['node', '/app/recipe.mjs'],
      defaults: {}, lane: 'api_container', port: 8080, timeoutMs: 300_000,
    });
    expect(loadConfig({
      ...env, CONTROL_URL: 'http://control.railway.internal:8080', PORT: '1234',
      RUNNER_LANE: 'browser_container', RECIPE_TIMEOUT_MS: '42', RECIPE_DEFAULTS_JSON: '{"example":true}',
    })).toMatchObject({ lane: 'browser_container', port: 1234, timeoutMs: 42, defaults: { example: true } });
    expect(loadConfig({ ...env, CONTROL_URL: 'http://127.0.0.1:1234' }).controlUrl).toBe('http://127.0.0.1:1234');
    for (const invalid of [
      { CONTROL_URL: 'https://name@127.0.0.1' }, { CONTROL_URL: 'https://example.com/path' },
      { CONTROL_URL: 'http://example.com' }, { CONTROL_URL: 'https://example.com/?q' },
      { WORKER_TOKEN: 'short' }, { RECIPE_COMMAND: '[""]' }, { RECIPE_COMMAND: 'node command' },
      { RECIPE_DEFAULTS_JSON: '[]' }, { RECIPE_DEFAULTS_JSON: 'not json' },
      { PORT: '99999' }, { RUNNER_LANE: 'native_media' }, { RECIPE_TIMEOUT_MS: '0' },
    ]) expect(() => loadConfig({ ...env, ...invalid })).toThrow('Invalid runner configuration');
  });
});

describe('control client', () => {
  it('sends scoped contracts and validates all responses without following redirects', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ job }))
      .mockResolvedValueOnce(Response.json({ renewedJobIds: [job.id] }))
      .mockResolvedValueOnce(Response.json({
        url: 'https://example.com/artifact', objectKey: 'key', headers: {}, expiresIn: 900, warning: null,
      }))
      .mockResolvedValueOnce(Response.json({ id: job.id }))
      .mockResolvedValueOnce(Response.json({ job: null }))
      .mockResolvedValueOnce(Response.json({ job: { id: 'fake' } }))
      .mockResolvedValueOnce(new Response(token, { status: 403 }));
    const client = new ControlClient(env.CONTROL_URL, token, fetcher);
    const signal = new AbortController().signal;
    await expect(client.claim('api_container', signal)).resolves.toEqual(job);
    await expect(client.heartbeat(job, signal)).resolves.toBe(true);
    await expect(client.presign(job, { method: 'GET', objectKey: 'key' }, signal)).resolves.toMatchObject({ objectKey: 'key' });
    await expect(client.complete(job, completion, signal)).resolves.toBeUndefined();
    await expect(client.claim('api_container', signal)).resolves.toBe(null);
    await expect(client.claim('api_container', signal)).rejects.toThrow();
    await expect(client.claim('api_container', signal)).rejects.toThrow('control_request_failed');
    fetcher.mockResolvedValueOnce(Response.json({ id: randomUUID() }));
    await expect(client.complete(job, completion, signal)).rejects.toThrow('control_completion_mismatch');
    expect(fetcher.mock.calls.slice(0, 4).map(([request, options]) => [
      String(request).replace(env.CONTROL_URL, ''), options?.redirect, options?.headers, JSON.parse(String(options?.body)),
    ])).toEqual([
      ['/api/workers/claim', 'error', expect.objectContaining({ authorization: 'Bearer ' + token }),
        { mode: 'active', openLanes: ['api_container'], archiveDriveMounted: false }],
      ['/api/workers/heartbeat', 'error', expect.anything(), { mode: 'active', leases: [{ jobId: job.id, attempt: 1 }] }],
      ['/api/storage/presign', 'error', expect.anything(), { method: 'GET', objectKey: 'key', jobId: job.id, attempt: 1 }],
      ['/api/jobs/' + job.id + '/complete', 'error', expect.anything(), { attempt: 1, ...completion }],
    ]);
  });
});

function deps() {
  return {
    claim: vi.fn().mockResolvedValue(null),
    heartbeat: vi.fn().mockResolvedValue(true),
    complete: vi.fn().mockResolvedValue(undefined),
    execute: vi.fn().mockResolvedValue(completion),
    log: logger,
  };
}

describe('wake drain and lease timing', () => {
  it('rejects request bodies before auth and caps header count without waking', async () => {
    const wake = vi.fn();
    const server = createServer(token, { wake });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || !address) throw Error('HTTP test failed to bind');
    const origin = 'http://127.0.0.1:' + address.port;
    const auth = { authorization: 'Bearer ' + token };
    try {
      expect(server.maxHeadersCount).toBe(32);
      const sized = await fetch(origin + '/wake', { method: 'POST', headers: auth, body: 'x'.repeat(4096) });
      expect(sized.status).toBe(413);
      expect(sized.headers.get('connection')).toBe('close');
      const chunked = await fetch(origin + '/wake', {
        method: 'POST', headers: auth, duplex: 'half',
        body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('x')); controller.close(); } }),
      } as RequestInit);
      expect(chunked.status).toBe(413);
      expect((await fetch(origin + '/health', { method: 'GET' })).status).toBe(200);
      expect(wake).not.toHaveBeenCalled();
      expect((await fetch(origin + '/wake', { method: 'POST', headers: auth })).status).toBe(202);
      expect(wake).toHaveBeenCalledOnce();
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('authenticates HTTP, coalesces duplicate wakes and stays idle after the empty claim', async () => {
    const methods = deps();
    methods.claim.mockResolvedValueOnce(job);
    const runner = new Runner('api_container', methods);
    const server = createServer(token, runner);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || !address) throw Error('HTTP test failed to bind');
    const origin = 'http://127.0.0.1:' + address.port;
    const wake = (auth: string) => fetch(origin + '/wake', {
      method: 'POST', headers: { authorization: 'Bearer ' + auth },
    });
    let finish!: (value: typeof completion) => void;
    methods.execute.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    try {
      expect((await fetch(origin + '/health')).status).toBe(200);
      expect((await fetch(origin + '/wake')).status).toBe(404);
      expect((await wake(token + '-wrong')).status).toBe(401);
      expect((await fetch(origin + '/wake', { method: 'POST' })).status).toBe(401);
      expect(methods.claim).not.toHaveBeenCalled();
      expect((await wake(token)).status).toBe(202);
      expect((await wake(token)).status).toBe(202);
      expect(methods.claim).toHaveBeenCalledTimes(1);
      finish(completion);
      await runner.idle();
      expect(methods.complete).toHaveBeenCalledExactlyOnceWith(job, completion, expect.any(AbortSignal));
      expect(methods.claim).toHaveBeenCalledTimes(2);
    } finally {
      finish(completion);
      await runner.stop();
      server.close();
      await once(server, 'close');
    }
  });

  it('renews every 30 seconds, aborts a refused lease, and leaves no timers after an empty queue', async () => {
    vi.useFakeTimers();
    const methods = deps();
    methods.claim.mockResolvedValueOnce(job);
    methods.heartbeat.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    methods.execute.mockImplementation((_job, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const runner = new Runner('api_container', methods);
    runner.wake();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(methods.heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await runner.idle();
    expect(methods.heartbeat).toHaveBeenCalledTimes(2);
    expect(methods.complete).not.toHaveBeenCalled();
    expect(methods.claim).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(methods.claim).toHaveBeenCalledTimes(2);
  });

  it('does not finish expired leases and reports claim, heartbeat and completion failures safely', async () => {
    vi.useFakeTimers();
    const methods = deps();
    const expired = { ...job, lease_expires_at: '2000-01-01T00:00:00Z' };
    methods.claim.mockResolvedValueOnce(expired).mockResolvedValueOnce(job)
      .mockResolvedValueOnce(job).mockRejectedValueOnce(new Error(token));
    methods.execute
      .mockImplementationOnce((_job, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(completion), { once: true });
      }))
      .mockRejectedValueOnce(new Error(token));
    methods.heartbeat.mockRejectedValueOnce(new Error(token));
    methods.complete.mockRejectedValueOnce(new Error(token));
    const runner = new Runner('api_container', methods);
    runner.wake();
    await vi.advanceTimersByTimeAsync(30_000);
    await runner.idle();
    expect(methods.complete).toHaveBeenCalledExactlyOnceWith(job, {
      status: 'failed', errorSummary: 'recipe_execution_failed',
    }, expect.any(AbortSignal));
    expect(logger.mock.calls.flat()).toEqual(['heartbeat_failed', 'completion_failed', 'claim_failed']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('checks the monotonic deadline before completion even if the timer did not run', async () => {
    vi.useFakeTimers();
    const methods = deps();
    methods.claim.mockResolvedValueOnce(job);
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    methods.execute.mockImplementationOnce(async () => {
      now.mockReturnValue(90_000);
      return completion;
    });
    const runner = new Runner('api_container', methods);
    runner.wake();
    await runner.idle();
    expect(methods.complete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not execute ineligible claims and ignores wakes after shutdown', async () => {
    const methods = deps();
    const jobs = [
      { ...job, lane: 'browser_container' },
      { ...job, requires_archive_drive: true },
      { ...job, offpeak_only: true },
    ];
    for (const claim of jobs) methods.claim.mockResolvedValueOnce(claim);
    const runner = new Runner('api_container', methods);
    runner.wake();
    await runner.idle();
    expect(methods.execute).not.toHaveBeenCalled();
    expect(methods.complete).toHaveBeenCalledTimes(jobs.length);
    expect(methods.complete).toHaveBeenLastCalledWith(jobs.at(-1), {
      status: 'failed', errorSummary: 'claim_not_eligible',
    }, expect.any(AbortSignal));
    await runner.stop();
    runner.wake();
    expect(methods.claim).toHaveBeenCalledTimes(jobs.length + 1);
  });
});

describe('recipe files and process', () => {
  it('runs argv, writes merged JSON to the input directory, cleans scratch and omits the bearer token', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'icm-studio-recipe-'));
    const script = join(workspace, 'recipe.mjs');
    const scratch = join(workspace, 'scratch');
    await writeFile(script, `
      import { readFileSync, writeFileSync } from 'node:fs';
      if (process.env.WORKER_TOKEN) process.exit(11);
      const [input, output] = process.argv.slice(2);
      const doc = JSON.parse(readFileSync(input));
      const envelope = ${JSON.stringify(result)};
      writeFileSync(output, JSON.stringify({ ...envelope, data: doc }));
    `);
    vi.stubEnv('WORKER_TOKEN', token);
    const transfer = {
      download: vi.fn(),
      upload: vi.fn(async (_job, _file, path) => JSON.parse(await readFile(path, 'utf8'))),
    };
    const signal = new AbortController().signal;
    try {
      await expect(runRecipe({
        ...recipeOptions, command: [process.execPath, script, join(scratch, 'in/input.json'), join(scratch, 'out/result.json')],
        defaults: { sample: 'default', carried: true },
      }, scratch, transfer, {
        ...job, payload_json: { recipe: 'echo', input: { sample: 'job' }, outputs: [{ filename: 'result.json' }] },
      }, signal)).resolves.toMatchObject({
        status: 'completed', outputs: [{ data: { sample: 'job', carried: true } }],
      });
      expect(await readdir(workspace)).toEqual(['recipe.mjs']);
      expect(transfer.upload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('recipe validation and cleanup', () => {
  const digest = '0'.repeat(64);
  const key = (filename: string) => `compute-inputs/${digest}/${filename}`;
  const artifact = (filename: string) => ({
    objectKey: key(filename), bytes: 1, sha256: digest, retention: 'ephemeral' as const,
  });
  const makeJob = (input_keys_json: string[], input_artifacts: Artifact[]) => ({
    ...job, payload_json: {}, input_keys_json, input_artifacts,
  });

  async function fixture() {
    const base = await mkdtemp(join(tmpdir(), 'icm-studio-recipe-case-'));
    const workspace = join(base, 'job');
    const input = join(workspace, 'in');
    const output = join(workspace, 'out');
    const transfer = { download: vi.fn().mockResolvedValue(undefined), upload: vi.fn() };
    const makeRecipe = (code: string) => [process.execPath, '--input-type=module', '-e', code];
    return {
      base, workspace, input, output, transfer, makeRecipe,
      dispose: () => rm(base, { recursive: true, force: true }),
    };
  }

  it('downloads exactly the verified manifest and returns needs_review for an evidence-bearing envelope', async () => {
    const test = await fixture();
    const data = artifact('sample.txt');
    const signal = new AbortController().signal;
    const review = { ...result, status: 'needs_judgment', needs_judgment: 'Confirm Echo fixture', evidence: ['fixture'] };
    const command = test.makeRecipe(`
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(join(test.output, 'result.json'))}, ${JSON.stringify(JSON.stringify(review))});
    `);
    try {
      await expect(runRecipe({ ...recipeOptions, command }, test.workspace, test.transfer,
        makeJob([data.objectKey], [data]), signal)).resolves.toEqual({ status: 'needs_review', outputs: [] });
      expect(test.transfer.download).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }),
        data, join(test.input, 'sample.txt'), signal);
      expect(await readdir(test.base)).toEqual([]);
    } finally {
      await test.dispose();
    }
  });

  it('rejects manifest mismatches, duplicate filenames, traversal, and reserved input.json', async () => {
    const test = await fixture();
    const signal = new AbortController().signal;
    const command = test.makeRecipe('process.exit(0)');
    const valid = artifact('normal.txt');
    const malformed = (objectKey: string) => ({ ...valid, objectKey });
    try {
      const oversized = Array.from({ length: 5 }, (_, index) => ({
        ...artifact(index + '.txt'), bytes: 5_000_000_000,
      }));
      const jobs = [
        makeJob([valid.objectKey], []),
        makeJob([valid.objectKey, valid.objectKey], [valid]),
        makeJob(oversized.map(({ objectKey }) => objectKey), oversized),
        makeJob([valid.objectKey], [malformed('compute-else/' + digest + '/normal.txt')]),
        makeJob([valid.objectKey], [malformed('compute-inputs/wrong/normal.txt')]),
        makeJob([valid.objectKey], [malformed(key('sub/normal.txt'))]),
        makeJob([valid.objectKey], [malformed(key(''))]),
        makeJob([valid.objectKey], [malformed(key(' space.txt'))]),
        makeJob([valid.objectKey], [artifact('unlisted.txt')]),
        makeJob([key('input.json')], [artifact('input.json')]),
        makeJob([key('one.txt'), key('ONE.txt')], [artifact('one.txt'), artifact('ONE.txt')]),
      ];
      for (const invalid of jobs) {
        await expect(runRecipe({ ...recipeOptions, command }, test.workspace, test.transfer, invalid, signal))
          .rejects.toThrow('invalid_input_manifest');
      }
      await expect(runRecipe({ ...recipeOptions, command, defaults: { x: 'a'.repeat(256 * 1024) } },
        test.workspace, test.transfer, makeJob([], []), signal)).rejects.toThrow('input_too_large');
      expect(test.transfer.download).not.toHaveBeenCalled();
    } finally {
      await test.dispose();
    }
  });

  it('rejects unsupported output shapes, unsafe output directories, failed and oversized results', async () => {
    const test = await fixture();
    const signal = new AbortController().signal;
    const claimed = makeJob([], []);
    const resultPath = join(test.output, 'result.json');
    const resultWriter = (value: object) => test.makeRecipe(`
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(resultPath)}, ${JSON.stringify(JSON.stringify(value))});
    `);
    try {
      await expect(runRecipe({ ...recipeOptions, command: resultWriter({ ...result, status: 'needs_judgment' }) },
        test.workspace, test.transfer, claimed, signal)).rejects.toThrow();
      await expect(runRecipe({ ...recipeOptions, command: resultWriter({ ...result, status: 'failed', error: 'fixture' }) },
        test.workspace, test.transfer, claimed, signal)).rejects.toThrow('recipe_result_failed');
      await expect(runRecipe({ ...recipeOptions, command: test.makeRecipe(`
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(resultPath)}, 'x'.repeat(300000));
      `) }, test.workspace, test.transfer, claimed, signal)).rejects.toThrow('invalid_artifact_file');
      await expect(runRecipe({ ...recipeOptions, command: test.makeRecipe(`
        import { rmdirSync, symlinkSync } from 'node:fs';
        rmdirSync(${JSON.stringify(test.output)});
        symlinkSync('.', ${JSON.stringify(test.output)});
      `) }, test.workspace, test.transfer, claimed, signal)).rejects.toThrow('invalid_output_directory');
      await expect(runRecipe({ ...recipeOptions, command: resultWriter(result) }, test.workspace, test.transfer, {
        ...claimed, payload_json: { recipe: 'echo', outputs: [{ filename: 'A.txt' }, { filename: 'a.txt' }] },
      }, signal)).rejects.toThrow();
      expect(await readdir(test.base)).toEqual([]);
      expect(test.transfer.upload).not.toHaveBeenCalled();
    } finally {
      await test.dispose();
    }
  });

  it('kills over-time recipes, rejects nonzero exits and always removes scratch', async () => {
    const test = await fixture();
    const signal = new AbortController().signal;
    const claimed = makeJob([], []);
    try {
      await expect(runRecipe({
        ...recipeOptions, timeoutMs: 50, command: test.makeRecipe('setInterval(() => {}, 1000)'),
      }, test.workspace, test.transfer, claimed, signal)).rejects.toMatchObject({ name: 'AbortError' });
      await expect(runRecipe({ ...recipeOptions, command: test.makeRecipe('process.exit(1)') },
        test.workspace, test.transfer, claimed, signal)).rejects.toThrow('recipe_exit_failed');
      await expect(runRecipe({ ...recipeOptions, command: [] }, test.workspace, test.transfer,
        claimed, signal)).rejects.toThrow('missing_recipe_command');
      await expect(runRecipe({ ...recipeOptions, command: test.makeRecipe('process.exit(0)') },
        test.workspace, test.transfer, claimed, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
      expect(await readdir(test.base)).toEqual([]);
    } finally {
      await test.dispose();
    }
  });
});
