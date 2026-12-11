import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

export type ProbeCommand = (file: string, args: readonly string[]) => Promise<string>;

const exec = promisify(execFile);

export const runProbe: ProbeCommand = async (file, args) => {
  const { stdout } = await exec(file, [...args], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { HOME: homedir(), LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  return stdout;
};

export async function probeOutput(run: ProbeCommand, file: string, args: readonly string[]): Promise<string> {
  try {
    return await run(file, args);
  } catch {
    return '';
  }
}
