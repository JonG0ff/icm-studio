import { describe, expect, it, vi } from 'vitest';
import { formatDoctor, runDoctor } from '../src/doctor.js';
import { verifyArchiveMount, SSD_FREE_FLOOR_BYTES } from '../src/governor/disk.js';
import { readIdleSeconds, overnightWindowSchema, inOvernightWindow } from '../src/governor/idle.js';
import { MacGovernor, type MacProbes } from '../src/governor/mac.js';
import { parsePower } from '../src/governor/power.js';
import { runProbe } from '../src/governor/probes.js';
import { parseBattery } from '../src/governor/thermal.js';

const mount = '/Volumes/ARCHIVE';
const sentinel = mount + '/.icm-studio-vault';
const config = { archiveMount: mount, dockerPath: '/usr/local/bin/docker' };
const AC_POWER = "Now drawing from 'AC Power'\n  -InternalBattery-0 80%; AC attached";
const SSD_FLOOR_KIB = 97_656_250;
const normalThermals = 'Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nNote: No CPU power status has been recorded';
const unknownThermals = 'Error:Failed to get thermal warning level with error code 0xe00002bc\nError: Failed to get performance warning level with error code 0xe00002bc\nError: No CPU power status with error code 0xe00002bc';
const statEntry = (dev: number, ino: number, kind: 'file' | 'dir' | 'link') => ({
  dev, ino, isFile: () => kind === 'file', isDirectory: () => kind === 'dir',
});

function setup(overrides: Partial<typeof defaults> = {}, archiveEntries = mounted()) {
  const outputs = { ...defaults, ...overrides };
  const run = vi.fn(async (file: string, argv: readonly string[]) => {
    const command = file === '/usr/bin/pmset' || file === '/usr/sbin/ioreg' ? [file, ...argv].join(' ') : file;
    return (outputs as Record<string, string | undefined>)[command] ?? '';
  });
  const lstat = vi.fn(async (path: string) => {
    const entry = archiveEntries.get(path);
    if (!entry) throw new Error('missing');
    return entry;
  });
  const probes = { run, lstat, now: () => new Date(2026, 11, 7, 12) } satisfies MacProbes;
  return { governor: new MacGovernor(config, probes), probes, outputs };
}

function mounted() {
  return new Map([
    ['/', statEntry(1, 1, 'dir')],
    ['/System/Volumes/Data', statEntry(2, 1, 'dir')],
    ['/Volumes', statEntry(2, 2, 'dir')],
    [mount, statEntry(3, 1, 'dir')],
    [sentinel, statEntry(3, 7, 'file')],
  ]);
}

function df(blocks: number) {
  return 'Filesystem   1024-blocks Used Available Capacity iused ifree %iused Mounted on\n'
    + `/dev/disk3s1 971350180 424333108 ${blocks} 49% 911 50000 1% /System/Volumes/Data\n`;
}

const defaults = {
  '/usr/bin/pmset -g batt': AC_POWER,
  '/usr/bin/pmset -g therm': normalThermals,
  '/usr/bin/osascript': '0\n',
  '/usr/sbin/ioreg -rn AppleSmartBattery': `      "CurrentCapacity" = 80
      "MaxCapacity" = 100
      "BatteryData" = {"Temperature"=2000,"CycleCount"=1}
      "Temperature" = 3013
      "DesignCapacity" = 6075
      "CycleCount" = 266
      "AppleRawMaxCapacity" = 5055`,
  '/usr/sbin/ioreg -c IOHIDSystem': '   | | |   "HIDIdleTime" = 900000000000',
  '/usr/bin/memory_pressure': 'The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 52%',
  '/usr/sbin/sysctl': '1\n',
  '/bin/df': df(SSD_FLOOR_KIB),
  '/usr/local/bin/docker': 'OrbStack\n',
};

function batteryTemp(outputs: Record<string, string>, value: number) {
  outputs['/usr/sbin/ioreg -rn AppleSmartBattery'] = defaults['/usr/sbin/ioreg -rn AppleSmartBattery'].replace('3013', String(value));
}

describe('MacGovernor', () => {
  it('reads the Tahoe telemetry format and recognizes the verified external volume', async () => {
    const { governor, probes } = setup({ '/usr/bin/pmset -g therm': unknownThermals });
    const snapshot = await governor.sample();
    expect(snapshot).toMatchObject({
      mode: 'idle', power: 'ac', thermalState: 'normal', thermalPolicy: 'normal', throttled: false,
      idleSeconds: 900, memoryPressure: 'normal', memoryFreePercent: 52, ssdFreeBytes: SSD_FREE_FLOOR_BYTES,
      archiveDriveMounted: true, containerReady: true,
      battery: { temperatureC: 30.13, chargePercent: 80, cycleCount: 266, maxCapacityMah: 5055 },
      pauseReasons: [],
    });
    expect(probes.run).toHaveBeenCalledWith('/usr/local/bin/docker',
      ['--context', 'orbstack', 'info', '--format', '{{.OperatingSystem}}']);
  });

  it('locks out at 39 °C and resumes only when strictly below 34 °C and thermals are normal', async () => {
    const { governor, outputs } = setup();
    batteryTemp(outputs, 3600);
    expect(await governor.sample()).toMatchObject({ throttled: true, thermalPolicy: 'soft', mode: 'idle' });
    batteryTemp(outputs, 3899);
    expect(await governor.sample()).toMatchObject({ throttled: true, thermalPolicy: 'soft' });
    batteryTemp(outputs, 3900);
    expect(await governor.sample()).toMatchObject({ mode: 'paused', thermalPolicy: 'hard', hardPaused: true });
    batteryTemp(outputs, 3400);
    expect(await governor.sample()).toMatchObject({ mode: 'paused', thermalPolicy: 'hard' });
    batteryTemp(outputs, 3399);
    outputs['/usr/bin/osascript'] = '1';
    expect(await governor.sample()).toMatchObject({ mode: 'paused', thermalPolicy: 'hard' });
    outputs['/usr/bin/osascript'] = '0';
    expect(await governor.sample()).toMatchObject({ mode: 'idle', thermalPolicy: 'normal' });
  });

  it('prioritizes a CPU speed restriction and fails closed on missing temperature or thermal data', async () => {
    const { governor, outputs } = setup({ '/usr/bin/pmset -g therm': 'CPU_Speed_Limit = 99' });
    expect(await governor.sample()).toMatchObject({ mode: 'paused', cpuSpeedLimit: 99, thermalState: 'critical' });
    outputs['/usr/bin/pmset -g therm'] = unknownThermals;
    outputs['/usr/bin/osascript'] = '';
    expect(await governor.sample()).toMatchObject({ mode: 'paused', thermalState: 'unknown' });
    outputs['/usr/bin/osascript'] = '0';
    outputs['/usr/sbin/ioreg -rn AppleSmartBattery'] = '';
    expect(await governor.sample()).toMatchObject({ mode: 'paused', battery: { temperatureC: null } });
  });

  it('soft-throttles at an elevated thermal warning and hard-pauses for serious pressure', async () => {
    const { governor, outputs } = setup({ '/usr/bin/pmset -g therm': 'Thermal Warning: 1' });
    expect(await governor.sample()).toMatchObject({ thermalState: 'elevated', thermalPolicy: 'soft' });
    outputs['/usr/bin/pmset -g therm'] = normalThermals;
    outputs['/usr/bin/osascript'] = '2';
    expect(await governor.sample()).toMatchObject({ thermalState: 'critical', thermalPolicy: 'hard', mode: 'paused' });
  });

  it.each([
    ["Now drawing from 'Battery Power'", '1', df(SSD_FLOOR_KIB), 'power'],
    ['invalid', '1', df(SSD_FLOOR_KIB), 'power'],
    [defaults['/usr/bin/pmset -g batt'], '2', df(SSD_FLOOR_KIB), 'memory'],
    [defaults['/usr/bin/pmset -g batt'], '4', df(SSD_FLOOR_KIB), 'memory'],
    [defaults['/usr/bin/pmset -g batt'], '', df(SSD_FLOOR_KIB), 'memory'],
    [defaults['/usr/bin/pmset -g batt'], '1', df(SSD_FLOOR_KIB - 1), 'ssd'],
    [defaults['/usr/bin/pmset -g batt'], '1', 'df failed', 'ssd'],
  ])('pauses claims when a global guard fails', async (power, pressure, free, reason) => {
    const { governor } = setup({
      '/usr/bin/pmset -g batt': power,
      '/usr/sbin/sysctl': pressure,
      '/bin/df': free,
    });
    expect(await governor.sample()).toMatchObject({ mode: 'paused', pauseReasons: [reason] });
  });

  it('does not autostart on battery or repeatedly restart an unresponsive container engine', async () => {
    const { outputs, probes } = setup({ '/usr/local/bin/docker': 'Docker Desktop', '/usr/bin/pmset -g batt': "Now drawing from 'Battery Power'" });
    const governor = new MacGovernor({ ...config, autoStartOrbStack: true }, probes);
    expect((await governor.sample()).containerReady).toBe(false);
    expect(probes.run).not.toHaveBeenCalledWith('/usr/bin/open', expect.anything());
    outputs['/usr/bin/pmset -g batt'] = defaults['/usr/bin/pmset -g batt'];
    expect((await governor.sample()).containerReady).toBe(false);
    expect((await governor.sample()).containerReady).toBe(false);
    expect(probes.run.mock.calls.filter(([bin]) => bin === '/usr/bin/open')).toEqual([['/usr/bin/open', ['-a', 'OrbStack']]]);
    outputs['/usr/local/bin/docker'] = 'OrbStack';
    expect((await governor.sample()).containerReady).toBe(true);
  });

  it('degrades to active if HID data is unavailable, or goes idle for the configured local window', async () => {
    const { outputs, probes } = setup();
    outputs['/usr/sbin/ioreg -c IOHIDSystem'] = '   | | |   "HIDIdleTime" = invalid';
    expect((await new MacGovernor(config, probes).sample()).mode).toBe('active');
    const overnight = { start: '11:00', end: '13:00' };
    expect((await new MacGovernor({ ...config, overnight }, probes).sample()).mode).toBe('idle');
  });

  it('fails closed when a required probe rejects', async () => {
    const { probes } = setup();
    probes.run.mockRejectedValue(new Error('permission denied'));
    const snapshot = await new MacGovernor(config, probes).sample();
    expect(snapshot.mode).toBe('paused');
    expect(snapshot.pauseReasons).toEqual(['power', 'thermal', 'memory', 'ssd']);
    expect(snapshot.containerReady).toBe(false);
  });
});

describe('archive mount verification', () => {
  it.each([
    [mount, statEntry(1, 34, 'dir')],
    [mount, statEntry(2, 35, 'dir')],
    [mount, statEntry(3, 1, 'link')],
    [sentinel, statEntry(3, 7, 'dir')],
    [sentinel, statEntry(3, 7, 'link')],
    [sentinel, statEntry(2, 7, 'file')],
  ])('rejects ghost mounts and invalid sentinel %s', async (path, entry) => {
    const { probes } = setup({}, mounted().set(path, entry));
    expect(await verifyArchiveMount(mount, probes.lstat)).toBe(false);
  });

  it('rejects a mount lost after reading the sentinel', async () => {
    const { probes } = setup();
    const original = probes.lstat.getMockImplementation()!;
    let resolveSentinel = false;
    probes.lstat.mockImplementation(async (path) => {
      if (path === sentinel) resolveSentinel = true;
      return path === mount && resolveSentinel ? statEntry(2, 34, 'dir') : original(path);
    });
    expect(await verifyArchiveMount(mount, probes.lstat)).toBe(false);
  });

  it('isolates an unplugged archive drive from other lanes', async () => {
    const entries = mounted();
    entries.delete(sentinel);
    expect(await setup({}, entries).governor.sample()).toMatchObject({ archiveDriveMounted: false, mode: 'idle' });
  });
});

describe('telemetry parsing and doctor', () => {
  it('uses the power source rather than per-device charging language', () => {
    expect(parsePower("Now drawing from 'Battery Power'\n AC attached")).toBe('battery');
    expect(parsePower("Now drawing from 'UPS Power'\n charging")).toBe('unknown');
  });

  it('supports explicitly selected deci-Kelvin and rejects an implausible reading', () => {
    expect(parseBattery('   "Temperature" = 3100', 'deci-kelvin').temperatureC).toBe(36.85);
    expect(parseBattery('   "Temperature" = 30000').temperatureC).toBeNull();
    expect(parseBattery('   "Temperature" = 0').temperatureC).toBeNull();
    expect(parseBattery('   "Temperature" = 3013\n   "CurrentCapacity" = 3800\n   "MaxCapacity" = 5000')).toMatchObject({
      temperatureC: 30.13, chargePercent: 76, maxCapacityMah: 5000,
    });
  });

  it('uses the least idle HID device and validates overnight boundaries', () => {
    expect(readIdleSeconds('  "HIDIdleTime" = 900000000000\n  "HIDIdleTime" = 7000000000')).toBe(7);
    const window = overnightWindowSchema.parse({ start: '22:00', end: '05:00' });
    expect(inOvernightWindow(new Date(2026, 11, 7, 22), window)).toBe(true);
    expect(inOvernightWindow(new Date(2026, 11, 7, 3), window)).toBe(true);
    expect(inOvernightWindow(new Date(2026, 11, 7, 5), window)).toBe(false);
    expect(overnightWindowSchema.safeParse({ start: '24:00', end: '05:00' }).success).toBe(false);
    expect(overnightWindowSchema.safeParse({ start: '05:00', end: '05:00' }).success).toBe(false);
  });

  it('prints a bounded summary and returns nonzero for an unready host', async () => {
    const { governor, outputs } = setup();
    const print = vi.fn();
    expect(await runDoctor(governor, print)).toBe(0);
    expect(print).toHaveBeenCalledWith(expect.stringMatching(/80%.*30\.13 °C.*266 cycles.*5055 mAh/));
    outputs['/usr/bin/pmset -g batt'] = '';
    const snapshot = await governor.sample();
    expect(formatDoctor(snapshot)).toContain('Worker mode: paused');
    expect(await runDoctor(governor, print)).toBe(1);
  });

  it('reports unavailable readings without dumping host command output', async () => {
    const { governor, outputs } = setup({
      '/usr/bin/pmset -g therm': 'CPU_Speed_Limit = 90',
      '/usr/bin/memory_pressure': '',
      '/usr/sbin/ioreg -rn AppleSmartBattery': '   "Serial" = "example-serial"',
      '/usr/sbin/ioreg -c IOHIDSystem': '',
      '/bin/df': '',
      '/usr/local/bin/docker': '',
    });
    const report = formatDoctor(await governor.sample());
    expect(report).toContain('CPU speed limit 90%');
    expect(report).toContain('HID idle: unknown');
    expect(report).toContain('Internal SSD free: unknown');
    expect(report).not.toContain(outputs['/usr/sbin/ioreg -rn AppleSmartBattery']);
  });

  it('executes probe arguments literally and does not inherit worker environment secrets', async () => {
    const privateValue = 'example-value';
    vi.stubEnv('MARLO_TEST_PRIVATE_VALUE', privateValue);
    try {
      const output = await runProbe(process.execPath, ['-e', 'process.stdout.write(process.argv[1] + ":" + process.env.MARLO_TEST_PRIVATE_VALUE)', '--', 'literal value']);
      expect(output).toBe('literal value:undefined');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
