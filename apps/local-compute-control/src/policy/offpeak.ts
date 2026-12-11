import { z } from 'zod';
import { slug } from '../contracts.js';

const timezoneSchema = z.string().min(1).max(100).refine((zone) => {
  // Intl also accepts fixed UTC offsets in newer Node versions.
  if (!/^[a-z]/i.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, 'expected an IANA time zone');

const minuteOfDay = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const endOfWindow = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/;
const windowSchema = z.strictObject({
  start: z.string().regex(clock).transform(minuteOfDay),
  end: z.string().regex(endOfWindow).transform(minuteOfDay),
}).refine(({ start, end }) => start !== end, 'expected a nonempty daily window');

const meteredSchema = z.strictObject({
  billing_mode: z.literal('metered_offpeak'),
  timezone: timezoneSchema,
  windows: z.array(windowSchema).min(1).max(16),
});

const subscriptionSchema = z.strictObject({
  billing_mode: z.literal('subscription_quota'),
  max_concurrent: z.number().int().min(1).max(100),
  max_calls: z.number().int().min(1).max(100_000),
  rolling_window_seconds: z.number().int().min(1).max(31 * 24 * 60 * 60),
});

export const offpeakPolicySchema = z.record(slug, z.discriminatedUnion('billing_mode', [
  meteredSchema,
  subscriptionSchema,
])).refine((providers) => Object.keys(providers).length <= 32);

export type OffpeakPolicy = z.infer<typeof offpeakPolicySchema>;

export function inProviderWindow(policy: z.infer<typeof meteredSchema>, at: Date): boolean {
  // Read the provider's local clock from an instant. This also handles midnight and both DST folds.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: policy.timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).formatToParts(at);
  const minutes = Number(parts.find(({ type }) => type === 'hour')?.value) * 60 +
    Number(parts.find(({ type }) => type === 'minute')?.value);
  return policy.windows.some(({ start, end }) =>
    start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end);
}
