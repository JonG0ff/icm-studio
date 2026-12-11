import { describe, expect, it } from 'vitest';
import { offpeakPolicySchema, inProviderWindow } from '../src/policy/offpeak.js';

function hours(timezone: string, start: string, end: string) {
  const policies = offpeakPolicySchema.parse({
    fixture: { billing_mode: 'metered_offpeak', timezone, windows: [{ start, end }] },
  });
  const policy = policies.fixture!;
  if (policy.billing_mode !== 'metered_offpeak') throw new Error('expected metered fixture');
  return policy;
}

describe('metered off-peak windows', () => {
  it('reads provider time at inclusive start and exclusive end regardless of Mac timezone', () => {
    const provider = hours('Asia/Shanghai', '22:00', '00:00');
    expect(inProviderWindow(provider, new Date('2026-12-08T13:59:59Z'))).toBe(false);
    expect(inProviderWindow(provider, new Date('2026-12-08T14:00:00Z'))).toBe(true);
    expect(inProviderWindow(provider, new Date('2026-12-08T16:00:00Z'))).toBe(false);
  });

  it('covers both halves of a window crossing midnight and accepts end-of-day notation', () => {
    const provider = hours('UTC', '23:00', '03:30');
    expect(inProviderWindow(provider, new Date('2026-12-08T23:59:59Z'))).toBe(true);
    expect(inProviderWindow(provider, new Date('2026-12-09T00:00:00Z'))).toBe(true);
    expect(inProviderWindow(provider, new Date('2026-12-09T03:30:00Z'))).toBe(false);
    expect(inProviderWindow(hours('UTC', '00:00', '24:00'), new Date('2026-12-09T00:00:00Z'))).toBe(true);
  });

  it('skips nonexistent spring-forward minutes and evaluates both fall-back occurrences', () => {
    const gap = hours('America/Chicago', '02:00', '03:00');
    expect(inProviderWindow(gap, new Date('2026-03-08T07:59:59Z'))).toBe(false);
    expect(inProviderWindow(gap, new Date('2026-03-08T08:00:00Z'))).toBe(false);
    const fold = hours('America/Chicago', '01:15', '01:30');
    expect(inProviderWindow(fold, new Date('2026-11-01T06:20:00Z'))).toBe(true);
    expect(inProviderWindow(fold, new Date('2026-11-01T07:20:00Z'))).toBe(true);
    expect(inProviderWindow(fold, new Date('2026-11-01T07:30:00Z'))).toBe(false);
  });

  it('rejects fixed offset strings, unknown IANA zones, empty windows and zero caps', () => {
    for (const zone of ['+08:00', 'America/Fixture']) expect(() => hours(zone, '23:00', '03:00')).toThrow();
    expect(() => hours('UTC', '01:00', '01:00')).toThrow();
    expect(() => hours('UTC', '24:00', '02:00')).toThrow();
    expect(offpeakPolicySchema.safeParse({
      fixture: { billing_mode: 'subscription_quota', max_concurrent: 0, max_calls: 2, rolling_window_seconds: 60 },
    }).success).toBe(false);
  });
});
