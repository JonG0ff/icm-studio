import { SSD_FREE_FLOOR_BYTES } from './governor/disk.js';
import type { GovernorSnapshot, HostGovernor } from './governor/interface.js';
import { SOFT_TEMP_C } from './governor/thermal.js';

function reading(value: number | null, suffix: string): string {
  return value === null ? 'unknown' : `${value}${suffix}`;
}

export function formatDoctor(snapshot: GovernorSnapshot): string {
  const { power, battery, thermalState, thermalPolicy, cpuSpeedLimit, idleSeconds, memoryPressure,
    memoryFreePercent, ssdFreeBytes, archiveDriveMounted, containerReady, mode, pauseReasons } = snapshot;
  const maxCapacity = reading(battery.maxCapacityMah, ' mAh');
  const ssdFree = ssdFreeBytes === null ? null : Math.floor(ssdFreeBytes / 100_000_000) / 10;
  const hold = pauseReasons.length ? ` (${pauseReasons.join(', ')})` : '';
  const speed = cpuSpeedLimit === null ? '' : ` (CPU speed limit ${cpuSpeedLimit}%)`;
  return [
    `Power: ${power}`,
    `Battery: ${reading(battery.chargePercent, '%')} | ${reading(battery.temperatureC, ' °C')} | ${reading(battery.cycleCount, ' cycles')} | max capacity ${maxCapacity}`,
    `Thermal: ${thermalState} / ${thermalPolicy}${speed}`,
    `HID idle: ${reading(idleSeconds === null ? null : Math.floor(idleSeconds), ' s')}`,
    `Memory pressure: ${memoryPressure} (${reading(memoryFreePercent, '%')} free)`,
    `Internal SSD free: ${reading(ssdFree, ' GB')} (floor ${SSD_FREE_FLOOR_BYTES / 1_000_000_000} GB)`,
    `External archive: ${archiveDriveMounted ? 'verified' : 'unavailable'}`,
    `OrbStack: ${containerReady ? 'ready' : 'unavailable'}`,
    `Worker mode: ${mode}${hold}`,
  ].join('\n');
}

export async function runDoctor(governor: HostGovernor, print: (report: string) => void = console.log): Promise<number> {
  const snapshot = await governor.sample();
  print(formatDoctor(snapshot));
  const temperature = snapshot.battery.temperatureC;
  const ready = snapshot.mode !== 'paused' && snapshot.containerReady && snapshot.archiveDriveMounted
    && temperature !== null && temperature < SOFT_TEMP_C && !snapshot.throttled;
  return ready ? 0 : 1;
}
