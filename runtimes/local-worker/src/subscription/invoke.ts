import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

export type CliName = 'agy' | 'claude' | 'codex';
export type CompletionReason = 'rate_limited' | 'auth_expired' | 'failed';
export type Completion = { ok: true; text: string; model: string; duration_ms: number }
  | { ok: false; reason: CompletionReason };

export interface CompletionRequest {
  model: string;
  prompt: string;
  system: string;
  maxTokens: number;
}

export interface CliCommands {
  agy?: string | undefined;
  claude?: string | undefined;
  codex?: string | undefined;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<CommandResult>;

const outputLimit = 256 * 1024;

function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export const runCommand: CommandRunner = (file, args, { cwd, env, timeoutMs }) => new Promise((resolve, reject) => {
  const child = spawn(file, args, { cwd, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let size = 0;
  let failure: 'limit' | 'timeout' | undefined;
  const stop = (reason: 'limit' | 'timeout') => {
    failure ??= reason;
    killGroup(child.pid);
  };
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  const capture = (target: Buffer[], chunk: Buffer) => {
    size += chunk.length;
    if (size > outputLimit) stop('limit');
    else target.push(chunk);
  };
  child.stdout.on('data', (chunk: Buffer) => capture(stdout, chunk));
  child.stderr.on('data', (chunk: Buffer) => capture(stderr, chunk));
  child.once('exit', () => killGroup(child.pid));
  child.once('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    if (failure) reject(new Error(failure === 'timeout' ? 'process_timeout' : 'process_output_limit'));
    else resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
  });
});

export function routeModel(model: string): CliName | null {
  if (model.startsWith('gemini-4-hydrogen-')) return 'agy';
  if (model.startsWith('claude-')) return 'claude';
  if (model.startsWith('gpt-') || model.startsWith('codex-')) return 'codex';
  return null;
}

function combinedPrompt(system: string, prompt: string) {
  return system ? `${system}\n\n${prompt}` : prompt;
}

export function completionArgs(cli: CliName, request: CompletionRequest, cwd: string): string[] {
  const prompt = combinedPrompt(request.system, request.prompt);
  if (cli === 'agy') {
    return [
      '-p', prompt, '--model', request.model, '--mode', 'plan', '--sandbox',
      '--output-format', 'json', '--print-timeout', '120s',
    ];
  }
  if (cli === 'claude') {
    return [
      '-p', request.prompt, '--model', request.model, '--output-format', 'json',
      '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--disable-slash-commands', '--permission-mode', 'plan',
      ...(request.system ? ['--system-prompt', request.system] : []),
    ];
  }
  return [
    'exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '--sandbox', 'read-only', '--color', 'never', '--json', '-m', request.model, '-C', cwd, '--', prompt,
  ];
}

export function childEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home, PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    TMPDIR: tmpdir(), LANG: 'C.UTF-8',
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
  };
}

function failureReason(text: string): CompletionReason {
  if (/rate[- ]?limit|quota|resource.?exhausted|too many requests|\b429\b/i.test(text)) return 'rate_limited';
  if (/auth(?:entication|orization)? (?:expired|required|failed)|sign in|log in|unauthenticated|invalid credentials|\b401\b|oauth token/i.test(text)) {
    return 'auth_expired';
  }
  return 'failed';
}

function textFrom(cli: CliName, stdout: string): { ok: true; text: string } | { ok: false; reason: CompletionReason } | null {
  if (cli === 'codex') {
    let text: string | null = null;
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string } };
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        text = event.item.text;
      }
    }
    return text?.trim() ? { ok: true, text: text.trim() } : null;
  }
  const data = JSON.parse(stdout) as {
    status?: string; response?: string; error?: unknown; result?: string; is_error?: boolean;
  };
  if (cli === 'agy') {
    if (data.status === 'SUCCESS' && typeof data.response === 'string' && data.response.trim()) {
      return { ok: true, text: data.response.trim() };
    }
    if (data.status === 'ERROR') return { ok: false, reason: failureReason(String(data.error ?? '')) };
    return null;
  }
  if (typeof data.result === 'string' && data.result.trim() && data.is_error !== true) return { ok: true, text: data.result.trim() };
  if (data.is_error === true) return { ok: false, reason: failureReason(String(data.result ?? '')) };
  return null;
}

function commandPath(cli: CliName, commands: CliCommands): string | null {
  const file = commands[cli];
  if (!file || !isAbsolute(file) || basename(file) !== cli) return null;
  return file;
}

export async function completeInference(
  request: CompletionRequest,
  commands: CliCommands,
  run: CommandRunner = runCommand,
  home = process.env.HOME ?? '',
): Promise<Completion> {
  const started = Date.now();
  const cli = routeModel(request.model);
  const file = cli ? commandPath(cli, commands) : null;
  if (!cli || !file || !isAbsolute(home)) return { ok: false, reason: 'failed' };
  const directory = await mkdtemp(join(tmpdir(), 'icm-studio-subscription-'));
  try {
    const args = completionArgs(cli, request, directory);
    const result = await run(file, args, { cwd: directory, env: childEnv(home), timeoutMs: 150_000 });
    let parsed: ReturnType<typeof textFrom> = null;
    try {
      parsed = textFrom(cli, result.stdout);
    } catch {
      parsed = null;
    }
    if (parsed?.ok && result.code === 0) {
      return { ok: true, text: parsed.text, model: request.model, duration_ms: Date.now() - started };
    }
    if (parsed && !parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: false, reason: failureReason(`${result.stderr}\n${result.stdout}`) };
  } catch {
    return { ok: false, reason: 'failed' };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
