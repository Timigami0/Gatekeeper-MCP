/**
 * Two limiters, both with fixed one-minute windows (DB5). Before authentication, an in-memory
 * shedder per IP, so that a flood costs no database work. After it, a bucket per token in
 * gatekeeper_app. stdio has no token and no bucket (SD2).
 */
import type pg from 'pg';

export const WINDOW_MS = 60_000;
export const IP_LIMIT = 60;
export const MAX_IP_KEYS = 10_000;
export const TOKEN_LIMIT = 30;
/** Longer than any IPv6 address with a zone name. */
const MAX_IP_CHARS = 64;

export interface IpShedder {
  /** False when the request is to be shed. */
  allow(ip: string): boolean;
  readonly size: number;
}

/** `now` is in milliseconds. The default is monotonic. */
export function createIpShedder(now: () => number = () => Math.trunc(performance.now())): IpShedder {
  // Insertion order is recency order: the first key is the least recently seen.
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    allow(ip) {
      if (ip === '' || ip.length > MAX_IP_CHARS) return false;
      const at = now();
      let window = windows.get(ip);
      if (window === undefined || at - window.startedAt >= WINDOW_MS) window = { startedAt: at, count: 0 };
      windows.delete(ip);
      windows.set(ip, window);
      if (windows.size > MAX_IP_KEYS) windows.delete(windows.keys().next().value!);
      if (window.count >= IP_LIMIT) return false;
      window.count += 1;
      return true;
    },
    get size() {
      return windows.size;
    },
  };
}

const WINDOW_OVER = `b.window_started_at <= now() - interval '60 seconds'`;

/**
 * Takes one call from the token's bucket, in one statement: the row lock of the upsert makes
 * concurrent callers queue. No returned row means the bucket is empty.
 */
export async function takeToken(db: Pick<pg.Pool, 'query'>, tokenId: string): Promise<boolean> {
  const { rows } = await db.query(
    `INSERT INTO public.rate_buckets AS b (token_id, tokens, window_started_at)
     VALUES ($1, $2::integer - 1, now())
     ON CONFLICT (token_id) DO UPDATE SET
       tokens = CASE WHEN ${WINDOW_OVER} THEN $2::integer - 1 ELSE b.tokens - 1 END,
       window_started_at = CASE WHEN ${WINDOW_OVER} THEN now() ELSE b.window_started_at END
     WHERE ${WINDOW_OVER} OR b.tokens > 0
     RETURNING b.tokens`,
    [tokenId, TOKEN_LIMIT],
  );
  return rows.length === 1;
}
