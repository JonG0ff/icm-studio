import { z } from 'zod';

export const IDLE_AFTER_SECONDS = 900;

const localTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const overnightWindowSchema = z.object({ start: localTime, end: localTime }).strict()
  .refine(({ start, end }) => start !== end, 'Overnight start and end must differ');
export type OvernightWindow = z.infer<typeof overnightWindowSchema>;

export function readIdleSeconds(output: string): number | null {
  const seconds = [...output.matchAll(/"HIDIdleTime"[ \t]*=[ \t]*(\d{1,20})[ \t]*$/gm)]
    .map((match) => Number(match[1]) / 1_000_000_000);
  return seconds.length ? Math.min(...seconds) : null;
}

export function inOvernightWindow(date: Date, window?: OvernightWindow): boolean {
  if (!window) return false;
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (window.start > window.end) return clock >= window.start || clock < window.end;
  return clock >= window.start && clock < window.end;
}
