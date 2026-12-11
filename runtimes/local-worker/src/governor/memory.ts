import type { MemoryPressure } from './interface.js';

export function readMemory(query: string, kernel: string): { pressure: MemoryPressure; freePercent: number | null } {
  const percentage = /System-wide memory free percentage:\s*(\d+)%/i.exec(query)?.[1];
  const free = percentage === undefined ? null : Number(percentage);
  const freePercent = free !== null && free <= 100 ? free : null;
  // memory_pressure -Q exposes free %, but pressure status comes from the kernel.
  // The sysctl returns NOTE_MEMORYSTATUS_PRESSURE_* flags, not a percentage.
  const level = kernel.trim();
  if (level === '1') return { pressure: 'normal', freePercent };
  if (level === '2') return { pressure: 'warn', freePercent };
  if (level === '4') return { pressure: 'critical', freePercent };
  return { pressure: 'unknown', freePercent };
}
