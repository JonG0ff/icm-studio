import type { PowerSource } from './interface.js';

export function parsePower(output: string): PowerSource {
  const source = /^Now drawing from '(AC Power|Battery Power)'\s*$/m.exec(output)?.[1];
  if (source === 'AC Power') return 'ac';
  if (source === 'Battery Power') return 'battery';
  return 'unknown';
}
