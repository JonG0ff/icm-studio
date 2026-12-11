import type { BatteryHealth, ThermalPolicy, ThermalState } from './interface.js';

export const SOFT_TEMP_C = 36;
export const HARD_TEMP_C = 39;
const RESUME_TEMP_C = 34;

export type BatteryTemperatureUnit = 'centi-celsius' | 'deci-kelvin';

const batteryFields = new Set([
  'Temperature', 'CurrentCapacity', 'MaxCapacity', 'AppleRawMaxCapacity', 'CycleCount',
]);

export function parseBattery(output: string, unit: BatteryTemperatureUnit = 'centi-celsius'): BatteryHealth {
  const fields = new Map<string, number>();
  for (const [, key, digits] of output.matchAll(/^[ \t]*"([A-Za-z]+)"[ \t]*=[ \t]*(\d+)[ \t]*$/gm)) {
    if (!key || !batteryFields.has(key)) continue;
    const value = Number(digits);
    if (Number.isSafeInteger(value)) fields.set(key, value);
  }
  const rawTemp = fields.get('Temperature');
  // AppleSmartBattery reports hundredths of °C on the target Apple Silicon Mac.
  // These raw ranges overlap, so hosts using tenths of Kelvin must opt in.
  const converted = unit === 'deci-kelvin' ? (rawTemp ?? 0) / 10 - 273.15 : (rawTemp ?? 0) / 100;
  const temperatureC = rawTemp && converted >= -20 && converted <= 100
    ? Math.round(converted * 100) / 100 : null;
  const max = fields.get('MaxCapacity') ?? 0;
  const charge = fields.get('CurrentCapacity');
  const chargePercent = charge !== undefined && max > 0 && charge <= max ? Math.round(charge / max * 100) : null;
  const maxCapacityMah = fields.get('AppleRawMaxCapacity') ?? (max > 100 ? max : null);
  return { temperatureC, chargePercent, maxCapacityMah, cycleCount: fields.get('CycleCount') ?? null };
}

export function readThermalState(pmset: string, foundation: string): {
  state: ThermalState;
  cpuSpeedLimit: number | null;
} {
  // Foundation covers Apple Silicon models where pmset lacks Intel-style indicators.
  const limit = /^\s*CPU_Speed_Limit\s*=\s*(\d+)[ \t]*$/m.exec(pmset)?.[1];
  const speed = limit === undefined ? null : Number(limit);
  const cpuSpeedLimit = speed !== null && speed <= 100 ? speed : null;
  const warning = /^(?:Thermal|Performance) Warning(?: Level)?[ \t]*[:=][ \t]*[1-9]\d*[ \t]*$/im.test(pmset);
  const provider = foundation.trim();
  let state: ThermalState = 'unknown';

  if ((cpuSpeedLimit !== null && cpuSpeedLimit < 100) || provider === '2' || provider === '3') {
    state = 'critical';
  } else if (provider === '1' || warning) {
    state = 'elevated';
  } else if (provider === '0' || cpuSpeedLimit === 100 || /No thermal warning level has been recorded/i.test(pmset)) {
    state = 'normal';
  }
  return { state, cpuSpeedLimit };
}

export function thermalPolicy(state: ThermalState, temperatureC: number | null, hardPaused: boolean): ThermalPolicy {
  if (state === 'critical' || state === 'unknown' || temperatureC === null || temperatureC >= HARD_TEMP_C) return 'hard';
  if (hardPaused && (temperatureC >= RESUME_TEMP_C || state !== 'normal')) return 'hard';
  if (temperatureC >= SOFT_TEMP_C || state === 'elevated') return 'soft';
  return 'normal';
}
