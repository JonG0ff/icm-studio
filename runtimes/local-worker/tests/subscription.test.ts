import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { completeInference, completionArgs, runCommand, type CommandRunner } from '../src/subscription/invoke.js';
import { startSubscriptionServer, subscriptionOptionsFromEnv } from '../src/subscription/server.js';

const token = 'b'.repeat(40);
const home = '/Users/test';
const commands = {
  agy: '/usr/local/bin/agy',
  claude: '/usr/local/bin/claude',
  codex: '/usr/local/bin/codex',
};
const prompt = 'secret-prompt-token-9f3a';
const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function runner(stdout: string, code = 0, stderr = ''): CommandRunner {
  return async () => ({ code, stdout, stderr });
}

describe('subscription argv', () => {
  it('keeps prompts in argument arrays and disables file, shell, and MCP tools', () => {
    const request = { model: 'gemini-4-hydrogen-medium', prompt, system: 'Be brief.', maxTokens: 32 };
    const agy = completionArgs('agy', request, '/tmp/empty');
    expect(agy[0]).toBe('-p');
    expect(agy[1]).toBe(`Be brief.\n\n${prompt}`);
    expect(agy).toEqual(expect.arrayContaining(['--mode', 'plan', '--sandbox', '--model', 'gemini-4-hydrogen-medium']));
    expect(agy.join(' ')).not.toContain('32');

    const claude = completionArgs('claude', { ...request, model: 'claude-opus-4-6' }, '/tmp/empty');
    expect(claude).toEqual(expect.arrayContaining(['-p', prompt, '--tools', '', '--strict-mcp-config', '--system-prompt', 'Be brief.']));
    expect(claude.some((arg) => arg.includes('&&') || arg.includes('|'))).toBe(false);

    const codex = completionArgs('codex', { ...request, model: 'gpt-5.4' }, '/tmp/empty');
    expect(codex).toEqual(expect.arrayContaining([
      'exec', '--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--',
    ]));
    expect(codex.at(-1)).toContain(prompt);
  });
});

describe('subscription server', () => {
  it('authenticates loopback completions and never logs the prompt or token', async () => {
    const events: string[] = [];
    const run: CommandRunner = async (file, args, options) => {
      expect(file).toBe('/usr/local/bin/agy');
      expect(args[1]).toContain(prompt);
      expect(options.env.ICM_SUBSCRIPTION_TOKEN).toBeUndefined();
      expect(options.env.HOME).toBe(home);
      return { code: 0, stdout: JSON.stringify({ status: 'SUCCESS', response: 'pong\n' }), stderr: '' };
    };
    const server = await startSubscriptionServer({
      host: '127.0.0.1', port: 0, token, commands, home, run, log: (event) => events.push(event),
    });
    servers.push(server);
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-medium', prompt, system: '', max_tokens: 32 }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, text: 'pong', model: 'gemini-4-hydrogen-medium' });
    expect(events).toEqual(['completion_ok']);
    expect(JSON.stringify(events)).not.toContain(prompt);
    expect(JSON.stringify(events)).not.toContain(token);
  });

  it('maps CLI failures to rate, auth, and generic reasons', async () => {
    const cases = [
      ['agy', 'gemini-4-hydrogen-low', 1, '', 'quota exceeded', 'rate_limited'],
      ['claude', 'claude-sonnet-4-6', 1, '', 'Please sign in', 'auth_expired'],
      ['codex', 'gpt-5.4', 1, 'not-json', 'boom', 'failed'],
    ] as const;
    for (const [cli, model, code, stdout, stderr, reason] of cases) {
      const result = await completeInference(
        { model, prompt, system: '', maxTokens: 16 },
        commands,
        runner(stdout, code, stderr),
        home,
      );
      expect(result).toEqual({ ok: false, reason });
    }
    await expect(completeInference(
      { model: 'gemini-2.5-pro', prompt, system: '', maxTokens: 16 }, commands, runner(''), home,
    )).resolves.toEqual({ ok: false, reason: 'failed' });
  });

  it('reads a Codex agent message and a Claude result', async () => {
    const codex = await completeInference(
      { model: 'codex-mini', prompt, system: 'rules', maxTokens: 8 },
      commands,
      runner('{"type":"item.completed","item":{"type":"agent_message","text":"ready"}}\n'),
      home,
    );
    expect(codex).toMatchObject({ ok: true, text: 'ready', model: 'codex-mini' });
    const claude = await completeInference(
      { model: 'claude-opus-4-6', prompt, system: '', maxTokens: 8 },
      commands,
      runner(JSON.stringify({ result: 'done', is_error: false })),
      home,
    );
    expect(claude).toMatchObject({ ok: true, text: 'done' });
  });

  it('rejects missing auth, bad bodies, and non-loopback binds', async () => {
    const server = await startSubscriptionServer({
      host: '127.0.0.1', port: 0, token, commands, home, run: runner('{}'), log: () => {},
    });
    servers.push(server);
    const url = `http://127.0.0.1:${server.port}/v1/complete`;
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(url, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: '{',
    })).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${server.port}/v1/other`, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: '{}',
    })).status).toBe(404);
    await expect(startSubscriptionServer({
      host: '0.0.0.0', port: 0, token, commands, home,
    })).rejects.toThrow('loopback_only');
    const directory = await mkdtemp(join(tmpdir(), 'subscription-env-'));
    expect(subscriptionOptionsFromEnv({
      HOME: directory, ICM_SUBSCRIPTION_TOKEN: token, ICM_SUBSCRIPTION_PORT: '0',
      ICM_SUBSCRIPTION_AGY: commands.agy,
    })).toMatchObject({ host: '127.0.0.1', port: 0, token, home: directory });
    expect(() => subscriptionOptionsFromEnv({ HOME: directory, ICM_SUBSCRIPTION_TOKEN: 'short' })).toThrow();
  });

  it('runs an argument array without a shell and reports a missing CLI as failed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'subscription-run-'));
    await expect(runCommand('/bin/echo', ['pong'], { cwd: directory, env: { PATH: '/bin' }, timeoutMs: 5_000 }))
      .resolves.toMatchObject({ code: 0, stdout: 'pong\n' });
    await expect(runCommand('/bin/sleep', ['5'], { cwd: directory, env: { PATH: '/bin' }, timeoutMs: 200 }))
      .rejects.toThrow('process_timeout');
    await expect(completeInference(
      { model: 'gemini-4-hydrogen-medium', prompt, system: '', maxTokens: 8 },
      { agy: '/tmp/missing/agy' },
      runCommand,
      home,
    )).resolves.toEqual({ ok: false, reason: 'failed' });
  });
});
