import { z } from 'zod';

/** Wait after a claim that returned no job, unless the worker config sets `emptyPollMs`. */
export const DEFAULT_EMPTY_POLL_MS = 15_000;
export const emptyPollMsSchema = z.number().int().min(5_000).max(60_000).default(DEFAULT_EMPTY_POLL_MS);
