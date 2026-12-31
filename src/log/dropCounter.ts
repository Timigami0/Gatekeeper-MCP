/**
 * Refused requests that must cost no database write are counted here. A few of each kind are
 * logged as samples, and the totals once per period. Memory is bounded: the kinds are fixed.
 */
import type { Logger } from './logger.js';

export type DropReason =
  | 'host'
  | 'origin'
  | 'path'
  | 'method'
  | 'body_too_large'
  | 'shed'
  | 'unauthorized'
  | 'auth_unavailable'
  | 'malformed'
  | 'rejected';

export const DROP_SUMMARY_MS = 60_000;
export const DROP_SAMPLES = 5;

export interface DropCounter {
  add(reason: DropReason): void;
  /** Logs the totals since the last summary, if anything was dropped, and starts over. */
  flush(): void;
  stop(): void;
}

export function createDropCounter(logger: Logger, periodMs: number = DROP_SUMMARY_MS): DropCounter {
  const counts = new Map<DropReason, number>();
  const flush = (): void => {
    if (counts.size === 0) return;
    logger.warn('dropped requests summary', { periodMs, dropped: Object.fromEntries(counts) });
    counts.clear();
  };
  const timer = setInterval(flush, periodMs);
  // The summary alone must not keep the process alive.
  timer.unref();
  return {
    add(reason) {
      const count = (counts.get(reason) ?? 0) + 1;
      counts.set(reason, count);
      // Nothing from the request is logged: no address, header or body.
      if (count <= DROP_SAMPLES) logger.warn('request dropped', { reason });
    },
    flush,
    stop() {
      clearInterval(timer);
      flush();
    },
  };
}
