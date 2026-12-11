import { probeOutput, type ProbeCommand } from './probes.js';

const ORBSTACK_START_RETRY_MS = 90_000;

export class OrbStackProbe {
  private lastLaunch = -Infinity;

  constructor(private readonly dockerPath: string, private readonly run: ProbeCommand) {}

  async sample(startIfNeeded: boolean, now: number): Promise<boolean> {
    const os = await probeOutput(this.run, this.dockerPath, ['--context', 'orbstack', 'info', '--format', '{{.OperatingSystem}}']);
    if (/^OrbStack(?:\s|$)/i.test(os.trim())) return true;
    if (startIfNeeded && now - this.lastLaunch >= ORBSTACK_START_RETRY_MS) {
      this.lastLaunch = now;
      await probeOutput(this.run, '/usr/bin/open', ['-a', 'OrbStack']);
    }
    return false;
  }
}
