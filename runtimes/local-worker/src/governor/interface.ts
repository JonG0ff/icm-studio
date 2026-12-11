export type Lane = 'api_container' | 'browser_container' | 'native_media';
export type Mode = 'active' | 'idle' | 'paused';
export type PowerSource = 'ac' | 'battery' | 'unknown';
export type ThermalState = 'normal' | 'elevated' | 'critical' | 'unknown';
export type ThermalPolicy = 'normal' | 'soft' | 'hard';
export type MemoryPressure = 'normal' | 'warn' | 'critical' | 'unknown';
export type PauseReason = 'power' | 'thermal' | 'memory' | 'ssd';

export interface BatteryHealth {
  temperatureC: number | null;
  chargePercent: number | null;
  cycleCount: number | null;
  maxCapacityMah: number | null;
}

export interface GovernorSnapshot {
  mode: Mode;
  throttled: boolean;
  hardPaused: boolean;
  containerReady: boolean;
  archiveDriveMounted: boolean;
  power: PowerSource;
  battery: BatteryHealth;
  thermalState: ThermalState;
  thermalPolicy: ThermalPolicy;
  cpuSpeedLimit: number | null;
  idleSeconds: number | null;
  memoryPressure: MemoryPressure;
  memoryFreePercent: number | null;
  ssdFreeBytes: number | null;
  pauseReasons: readonly PauseReason[];
}

export interface HostGovernor {
  sample(): Promise<GovernorSnapshot>;
}
