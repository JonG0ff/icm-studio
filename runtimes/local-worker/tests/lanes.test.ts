import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LaneExecutor } from '../src/lanes/executor.js';
import { withScratch } from '../src/lanes/scratch.js';
import { runProcess, type ProcessRunner } from '../src/lanes/process.js';
import { recipesSchema } from '../src/lanes/recipes.js';

const image = `sha256:${'a'.repeat(64)}`;
const validResult = { status: 'ok', data: {}, needs_judgment: null, evidence: [], usage: null, error: null };
const media = { lane: 'native_media', tool: 'ffmpeg', executable: '/usr/local/bin/ffmpeg', args: ['-i', 'in/test.mov', 'out/test.mp4'] };
const recipes = recipesSchema.parse({
  echo: { lane: 'api_container', image, input: { hello: 'world' } },
  browser: { lane: 'browser_container', image },
  media,
});
const roots: string[] = [];

async function setup(command: ProcessRunner) {
  const scratchRoot = await mkdtemp(join(await realpath(tmpdir()), 'icm-studio-worker-test-'));
  roots.push(scratchRoot);
  return { scratchRoot, executor: new LaneExecutor({ scratchRoot, dockerPath: '/usr/local/bin/docker', recipes, command }) };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('trusted lane recipes', () => {
  it('requires pinned images, known tools and valid local paths', () => {
    expect(recipesSchema.safeParse({ echo: { lane: 'api_container', image: 'latest' } }).success).toBe(false);
    expect(recipesSchema.safeParse({ media: { ...media, tool: 'bash', executable: '/bin/bash' } }).success).toBe(false);
    expect(recipesSchema.safeParse({ media: { ...media, executable: 'ffmpeg' } }).success).toBe(false);
    expect(recipesSchema.safeParse({ media: { ...media, args: ['-i', 'in/../../unsafe'] } }).success).toBe(false);
    expect(recipesSchema.safeParse({ ['__proto__']: media }).success).toBe(false);
    expect(recipesSchema.safeParse({ echo: { lane: 'api_container', image, network: 'open' } }).success).toBe(false);
    expect(recipesSchema.safeParse({ echo: { lane: 'api_container', image, mounts: [{ source: 'cutouts', target: '/assets/cutouts' }] } }).success).toBe(false);
    expect(recipesSchema.safeParse({ echo: { lane: 'api_container', image, mounts: [{ source: '/tmp/cutouts', target: '/etc/passwd' }] } }).success).toBe(false);
    expect(recipesSchema.safeParse({ echo: { lane: 'api_container', image, mounts: [{ source: '/tmp/a,b', target: '/assets/cutouts' }] } }).success).toBe(false);
  });

  it('never runs unknown, wrong-lane or pre-aborted recipes', async () => {
    const command = vi.fn<ProcessRunner>();
    const { executor, scratchRoot } = await setup(command);
    const signal = new AbortController().signal;
    expect(executor.enabledLanes).toEqual(['api_container', 'browser_container', 'native_media']);
    await expect(executor.run({ lane: 'api_container', recipe: 'constructor' }, signal)).rejects.toThrow('recipe_unavailable');
    await expect(executor.run({ lane: 'api_container', recipe: 'media' }, signal)).rejects.toThrow('recipe_unavailable');
    await expect(executor.run({ lane: 'api_container', recipe: 'echo' }, AbortSignal.abort())).rejects.toThrow('execution_aborted');
    expect(command).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });
});

describe('container lanes', () => {
  it('runs sealed on the OrbStack context, stages input, reads a result and removes scratch', async () => {
    const command = vi.fn<ProcessRunner>(async (_file, args, options) => {
      if (args[2] === 'create') {
        const value = JSON.parse(await readFile(join(options.cwd, 'in/input.json'), 'utf8'));
        expect(value).toEqual({ hello: 'world' });
        await writeFile(join(options.cwd, 'out/result.json'), JSON.stringify(validResult));
      }
      return args[2] === 'wait' ? '0' : '';
    });
    const { executor, scratchRoot } = await setup(command);
    await expect(executor.run({ lane: 'api_container', recipe: 'echo' }, new AbortController().signal, 0.7)).resolves.toBe('completed');
    const [file, args, options] = command.mock.calls[0]!;
    expect(file).toBe('/usr/local/bin/docker');
    expect(args.slice(0, 3)).toEqual(['--context', 'orbstack', 'create']);
    expect(args).toEqual(expect.arrayContaining([
      '--user', 'nobody', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt',
      'no-new-privileges', '--network', 'none', '--memory', '512m', '--cpus', '0.7', '--pids-limit',
      '--pull', 'never', expect.stringContaining('target=/in,readonly'), expect.stringContaining('target=/out'),
      image,
    ]));
    expect(Object.keys(options.env).sort()).toEqual(['HOME', 'PATH']);
    expect(command.mock.calls.map(([, args]) => args[2])).toEqual(['create', 'start', 'wait', 'rm']);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it('shallow-merges submitted input over recipe defaults without changing those defaults', async () => {
    const seen: unknown[] = [];
    const command = vi.fn<ProcessRunner>(async (_file, args, { cwd }) => {
      if (args[2] === 'create') {
        seen.push(JSON.parse(await readFile(join(cwd, 'in/input.json'), 'utf8')));
        await writeFile(join(cwd, 'out/result.json'), JSON.stringify(validResult));
      }
      return args[2] === 'wait' ? '0' : '';
    });
    const { executor } = await setup(command);
    const signal = new AbortController().signal;
    const input = { hello: 'job', newKey: [true, null, { count: 1 }] };
    await expect(executor.run({ lane: 'api_container', recipe: 'echo', input }, signal)).resolves.toBe('completed');
    await expect(executor.run({ lane: 'api_container', recipe: 'echo' }, signal)).resolves.toBe('completed');
    await expect(executor.run({ lane: 'browser_container', recipe: 'browser' }, signal)).resolves.toBe('completed');
    expect(seen).toEqual([{ hello: 'job', newKey: [true, null, { count: 1 }] }, { hello: 'world' }, {}]);
  });

  it('caps the merged file at 256 KiB of UTF-8 and never launches an oversized container', async () => {
    const command = vi.fn<ProcessRunner>(async (_file, args, { cwd }) => {
      if (args[2] === 'create') {
        expect((await readFile(join(cwd, 'in/input.json'))).length).toBe(256 * 1024);
        await writeFile(join(cwd, 'out/result.json'), JSON.stringify(validResult));
      }
      return args[2] === 'wait' ? '0' : '';
    });
    const { executor, scratchRoot } = await setup(command);
    const signal = new AbortController().signal;
    const input = { text: 'é'.repeat((256 * 1024 - Buffer.byteLength('{"text":""}')) / 2) + 'a' };
    const job = { lane: 'browser_container', recipe: 'browser', input } as const;
    expect(Buffer.byteLength(JSON.stringify(input))).toBe(256 * 1024);
    await expect(executor.run(job, signal)).resolves.toBe('completed');
    command.mockClear();

    const jobWithDefaults = { lane: 'api_container', recipe: 'echo', input } as const;
    await expect(executor.run(jobWithDefaults, signal)).rejects.toMatchObject({ code: 'input_too_large' });
    expect(command).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it('opens outbound network and read-only asset mounts only when the recipe opts in', async () => {
    const command = vi.fn<ProcessRunner>(async (_file, args, options) => {
      if (args[2] === 'create') await writeFile(join(options.cwd, 'out/result.json'), JSON.stringify(validResult));
      return args[2] === 'wait' ? '0' : '';
    });
    const scratchRoot = await mkdtemp(join(await realpath(tmpdir()), 'icm-studio-worker-test-'));
    roots.push(scratchRoot);
    const opted = recipesSchema.parse({
      carousel: {
        lane: 'api_container', image, network: true, idleOnly: true,
        mounts: [{ source: '/var/tmp/cutouts', target: '/assets/cutouts' }],
      },
    });
    const executor = new LaneExecutor({ scratchRoot, dockerPath: '/usr/local/bin/docker', recipes: opted, command });
    await expect(executor.run({ lane: 'api_container', recipe: 'carousel' }, new AbortController().signal)).resolves.toBe('completed');
    const args = command.mock.calls[0]![1];
    const network = args.indexOf('--network');
    expect(args[network + 1]).toBe('bridge');
    expect(args.join('\0')).not.toContain('--network\0none');
    expect(args).toContain('type=bind,source=/var/tmp/cutouts,target=/assets/cutouts,readonly');
  });

  it.each([
    ['failed envelope', { ...validResult, status: 'failed', error: 'sensitive detail' }, '0', 'container_failed'],
    ['malformed envelope', { ...validResult, status: 'needs_judgment' }, '0', 'invalid_container_result'],
    ['nonzero exit', validResult, '127', 'container_failed'],
    ['missing output', undefined, '0', 'invalid_container_result'],
  ])('rejects %s without copying job output to its error', async (_reason, envelope, exit, error) => {
    const command = vi.fn<ProcessRunner>(async (_file, args, options) => {
      if (args[2] === 'create' && envelope) await writeFile(join(options.cwd, 'out/result.json'), JSON.stringify(envelope));
      return args[2] === 'wait' ? exit : '';
    });
    const { executor, scratchRoot } = await setup(command);
    await expect(executor.run({ lane: 'browser_container', recipe: 'browser' }, new AbortController().signal))
      .rejects.toThrow(error);
    expect(command.mock.calls.at(-1)?.[1].slice(2, 4)).toEqual(['rm', '--force']);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it('maps an envelope requiring judgment to needs_review', async () => {
    const command: ProcessRunner = async (_file, args, options) => {
      if (args[2] === 'create') {
        await writeFile(join(options.cwd, 'out/result.json'), JSON.stringify({
          ...validResult, status: 'needs_judgment', needs_judgment: 'Inspect disposable test result',
        }));
      }
      return args[2] === 'wait' ? '0' : '';
    };
    const { executor } = await setup(command);
    await expect(executor.run({ lane: 'browser_container', recipe: 'browser' }, new AbortController().signal)).resolves.toBe('needs_review');
  });

  it('checks cancellation before starting, even if Docker had to finish creating first', async () => {
    const controller = new AbortController();
    const command = vi.fn<ProcessRunner>(async (_file, args) => {
      if (args[2] === 'create') controller.abort();
      return '';
    });
    const { executor } = await setup(command);
    await expect(executor.run({ lane: 'browser_container', recipe: 'browser' }, controller.signal)).rejects.toThrow('execution_aborted');
    expect(command.mock.calls.map(([, args]) => args[2])).toEqual(['create', 'rm']);
  });

  it('rejects symlinked output and verifies storage is local', async () => {
    const command: ProcessRunner = async (_file, args, options) => {
      if (args[2] === 'create') await symlink('/etc/hosts', join(options.cwd, 'out/result.json'));
      return args[2] === 'wait' ? '0' : '';
    };
    const { executor, scratchRoot } = await setup(command);
    const signal = new AbortController().signal;
    await expect(executor.run({ lane: 'browser_container', recipe: 'browser' }, signal)).rejects.toThrow('invalid_container_result');
    const alias = join(scratchRoot, 'alias');
    await symlink(scratchRoot, alias, 'dir');
    const aliased = new LaneExecutor({ scratchRoot: alias, dockerPath: '/usr/local/bin/docker', recipes, command });
    await expect(aliased.run({ lane: 'native_media', recipe: 'media' }, signal)).rejects.toThrow('unsafe_scratch_root');
  });
});

describe('native media', () => {
  it('rejects even an empty job input object before invoking a native tool', async () => {
    const command = vi.fn<ProcessRunner>();
    const { executor, scratchRoot } = await setup(command);
    const job = { lane: 'native_media', recipe: 'media', input: {} } as const;
    await expect(executor.run(job, new AbortController().signal)).rejects.toMatchObject({ code: 'input_not_supported' });
    expect(command).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it('runs the locally pinned argument array under taskpolicy, isolates environment and always cleans up', async () => {
    const command = vi.fn<ProcessRunner>().mockRejectedValue(new Error('hidden process failure'));
    const { executor, scratchRoot } = await setup(command);
    await expect(executor.run({ lane: 'native_media', recipe: 'media' }, new AbortController().signal)).rejects.toThrow('native_media_failed');
    const [file, args, options] = command.mock.calls[0]!;
    expect(file).toBe('/usr/sbin/taskpolicy');
    expect(args).toEqual(['-b', media.executable, ...media.args]);
    expect(basename(options.cwd)).toMatch(/^job-/);
    expect(options.env).toEqual({ HOME: options.cwd, TMPDIR: join(options.cwd, 'tmp'), PATH: expect.stringContaining('/usr/bin:/bin') });
    expect(options.captureStdout).toBe(false);
    expect(await readdir(scratchRoot)).toEqual([]);
    command.mockResolvedValue('');
    await expect(executor.run({ lane: 'native_media', recipe: 'media' }, new AbortController().signal)).resolves.toBe('completed');
    expect(await readdir(scratchRoot)).toEqual([]);
  });
});

describe('process runner', () => {
  const options = { env: {}, cwd: '/', timeoutMs: 10_000 };

  it('captures bounded stdout and rejects nonzero exit or a missing binary', async () => {
    await expect(runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], options)).resolves.toBe('ok');
    await expect(runProcess('/usr/bin/false', [], options)).rejects.toThrow('process_failed');
    await expect(runProcess('/invalid/binary', [], options)).rejects.toThrow();
    await expect(runProcess(process.execPath, ['-e', 'process.stdout.write("a".repeat(100_000))'], options))
      .rejects.toThrow('process_output_limit');
  });

  it('kills the process group on abort or timeout', async () => {
    const args = ['-e', 'setInterval(() => {}, 1000)'];
    await expect(runProcess(process.execPath, args, { ...options, timeoutMs: 10 })).rejects.toThrow('process_timeout');
    const controller = new AbortController();
    const child = runProcess(process.execPath, args, { ...options, signal: controller.signal });
    controller.abort();
    await expect(child).rejects.toThrow('execution_aborted');
    await expect(runProcess(process.execPath, args, { ...options, signal: controller.signal })).rejects.toThrow('execution_aborted');
  });
});

it('executes only in private scratch after staging and leaves output for upload', async () => {
  const command: ProcessRunner = async (_file, _args, options) => {
    expect(await readFile(join(options.cwd, 'in', 'test.mov'), 'utf8')).toBe('verified');
    await writeFile(join(options.cwd, 'out', 'test.mp4'), 'rendered');
    return '';
  };
  const { executor, scratchRoot } = await setup(command);
  const task = { lane: 'native_media', recipe: 'media' } as const;
  const signal = new AbortController().signal;
  await expect(executor.run(task, signal, undefined, scratchRoot)).rejects.toThrow('unsafe_scratch_root');
  await withScratch(scratchRoot, async (directory) => {
    await writeFile(join(directory, 'in', 'test.mov'), 'verified');
    await expect(executor.run(task, signal, undefined, directory)).resolves.toBe('completed');
    expect(await readFile(join(directory, 'out', 'test.mp4'), 'utf8')).toBe('rendered');
  });
  expect(await readdir(scratchRoot)).toEqual([]);
});
