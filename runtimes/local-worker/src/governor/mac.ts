import { lstat } from 'node:fs/promises';
import { INTERNAL_DATA_VOLUME, readDiskFree, SSD_FREE_FLOOR_BYTES, verifyArchiveMount, type ReadVolumeEntry } from './disk.js';
import { IDLE_AFTER_SECONDS, inOvernightWindow, readIdleSeconds, type OvernightWindow } from './idle.js';
import type { GovernorSnapshot, HostGovernor, PauseReason } from './interface.js';
import { readMemory } from './memory.js';
import { OrbStackProbe } from './orbstack.js';
import { parsePower } from './power.js';
import { probeOutput, runProbe, type ProbeCommand } from './probes.js';
import { parseBattery, readThermalState, thermalPolicy, type BatteryTemperatureUnit } from './thermal.js';

export interface MacGovernorConfig {
  archiveMount: string;
  dockerPath: string;
  overnight?: OvernightWindow;
  autoStartOrbStack?: boolean;
  batteryTemperatureUnit?: BatteryTemperatureUnit;
}

export interface MacProbes {
  run: ProbeCommand;
  lstat: ReadVolumeEntry;
  now: () => Date;
}

const systemProbes: MacProbes = { run: runProbe, lstat, now: () => new Date() };
const FOUNDATION_THERMAL_STATE = 'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState';

export class MacGovernor implements HostGovernor {
  private hardPaused = false;
  private readonly orbstack: OrbStackProbe;

  constructor(private readonly config: MacGovernorConfig, private readonly probes = systemProbes) {
    this.orbstack = new OrbStackProbe(config.dockerPath, probes.run);
  }

  async sample(): Promise<GovernorSnapshot> {
    const { run, lstat: readEntry, now } = this.probes;
    const [powerText, pmset, batteryText, foundation, hid, pressureText, pressureLevel, disk, archiveDriveMounted] = await Promise.all([
      probeOutput(run, '/usr/bin/pmset', ['-g', 'batt']),
      probeOutput(run, '/usr/bin/pmset', ['-g', 'therm']),
      probeOutput(run, '/usr/sbin/ioreg', ['-rn', 'AppleSmartBattery']),
      probeOutput(run, '/usr/bin/osascript', ['-l', 'JavaScript', '-e', FOUNDATION_THERMAL_STATE]),
      probeOutput(run, '/usr/sbin/ioreg', ['-c', 'IOHIDSystem']),
      probeOutput(run, '/usr/bin/memory_pressure', ['-Q']),
      probeOutput(run, '/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']),
      probeOutput(run, '/bin/df', ['-k', INTERNAL_DATA_VOLUME]),
      verifyArchiveMount(this.config.archiveMount, readEntry),
    ]);
    const power = parsePower(powerText);
    const battery = parseBattery(batteryText, this.config.batteryTemperatureUnit);
    const { state: thermalState, cpuSpeedLimit } = readThermalState(pmset, foundation);
    const thermal = thermalPolicy(thermalState, battery.temperatureC, this.hardPaused);
    this.hardPaused = thermal === 'hard';
    const { pressure: memoryPressure, freePercent: memoryFreePercent } = readMemory(pressureText, pressureLevel);
    const ssdFreeBytes = readDiskFree(disk);
    const idleSeconds = readIdleSeconds(hid);
    const pauseReasons: PauseReason[] = [];
    if (power !== 'ac') pauseReasons.push('power');
    if (thermal === 'hard') pauseReasons.push('thermal');
    if (memoryPressure !== 'normal') pauseReasons.push('memory');
    if (ssdFreeBytes === null || ssdFreeBytes < SSD_FREE_FLOOR_BYTES) pauseReasons.push('ssd');
    const currentTime = now();
    const idle = (idleSeconds ?? 0) >= IDLE_AFTER_SECONDS || inOvernightWindow(currentTime, this.config.overnight);
    const mode = pauseReasons.length ? 'paused' : idle ? 'idle' : 'active';
    const mayStartOrbStack = this.config.autoStartOrbStack === true && mode !== 'paused' && thermal === 'normal';
    const containerReady = await this.orbstack.sample(mayStartOrbStack, currentTime.getTime());
    return {
      mode, throttled: thermal === 'soft', hardPaused: this.hardPaused, thermalPolicy: thermal, containerReady, archiveDriveMounted,
      power, battery, thermalState, cpuSpeedLimit, idleSeconds, memoryPressure, memoryFreePercent, ssdFreeBytes, pauseReasons,
    };
  }
}
