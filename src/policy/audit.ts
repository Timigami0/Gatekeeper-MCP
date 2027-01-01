/**
 * The audit trail: one hash chain per tenant, serialized on the tenant's head row (ADR-006).
 * Arguments are stored only as a keyed HMAC. A compromised gateway that holds the key can
 * still append forged rows: the chain shows alteration, not truth.
 */
import { createHmac } from 'node:crypto';
import type pg from 'pg';
import { canonicalJson } from './manifest.js';

export const AUDIT_UNAVAILABLE = 'AUDIT_UNAVAILABLE';
export const RECENT_LIMIT = 50;

/** The audit row was not committed. The caller must not receive what it asked for. */
export class AuditUnavailableError extends Error {
  readonly code = AUDIT_UNAVAILABLE;

  constructor(cause: unknown) {
    super(AUDIT_UNAVAILABLE, { cause });
    this.name = 'AuditUnavailableError';
  }
}

export interface AuditEvent {
  readonly traceId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly tokenId: string | null;
  readonly toolName: string;
  readonly argsHmac: Buffer;
  readonly durationMs: number;
  readonly outcome: string;
  readonly riskFlags: readonly string[];
}

interface ChainedEvent extends AuditEvent {
  readonly seq: bigint;
  readonly prevHash: Buffer | null;
  /** UTC with six fraction digits, the precision of the column. */
  readonly createdAt: string;
}

export function hashArgs(key: Buffer, args: unknown): Buffer {
  return createHmac('sha256', key).update(canonicalJson(args), 'utf8').digest();
}

/**
 * Every stored column and the previous hash, as a JSON array: each value is delimited and
 * typed, so no two rows encode alike. The key is derived, so that an args_hmac, which callers
 * can read and choose the input of, never doubles as a row hash.
 */
function rowHash(key: Buffer, event: ChainedEvent): Buffer {
  const rowKey = createHmac('sha256', key).update('gatekeeper.audit.row.v1').digest();
  const encoded = JSON.stringify([
    // uuid columns come back in lower case, whatever was written.
    event.tenantId.toLowerCase(),
    event.seq.toString(),
    event.traceId,
    event.actorId,
    event.tokenId?.toLowerCase() ?? null,
    event.toolName,
    event.argsHmac.toString('hex'),
    event.durationMs,
    event.outcome,
    event.riskFlags,
    event.prevHash?.toString('hex') ?? null,
    event.createdAt,
  ]);
  return createHmac('sha256', rowKey).update(encoded, 'utf8').digest();
}

/** Runs `work` in one transaction. Nothing is committed unless all of it succeeds. */
export async function inTransaction<T>(client: pg.ClientBase, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    const value = await work();
    // COMMIT of a transaction that a swallowed error aborted reports ROLLBACK, without failing.
    if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('the transaction was rolled back');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Runs `work` on a pool connection of its own. A connection is reused only after success. */
export async function withPoolClient<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // A connection lost between two statements is also reported by the next one.
  const ignore = () => {};
  client.on('error', ignore);
  let broken = true;
  try {
    const value = await work(client);
    broken = false;
    return value;
  } finally {
    client.off('error', ignore);
    client.release(broken);
  }
}

/**
 * Appends to the tenant's chain inside the caller's open transaction, so that a write and its
 * audit row commit together. Call it after the write: the head row stays locked until commit.
 * A sequence conflict is not retried.
 */
export async function appendAuditInTransaction(client: pg.ClientBase, key: Buffer, event: AuditEvent): Promise<void> {
  const head = await client.query<{ last_seq: string; head_hash: Buffer | null }>(
    'SELECT last_seq, head_hash FROM public.tenant_audit_heads WHERE tenant_id = $1 FOR UPDATE',
    [event.tenantId],
  );
  const [current] = head.rows;
  if (current === undefined) throw new Error('the tenant has no audit head');
  const chained: ChainedEvent = {
    ...event,
    seq: BigInt(current.last_seq) + 1n,
    prevHash: current.head_hash,
    createdAt: new Date().toISOString().replace('Z', '000Z'),
  };
  const hash = rowHash(key, chained);
  const inserted = await client.query(
    `INSERT INTO public.audit_events
       (tenant_id, seq, trace_id, actor_id, token_id, tool_name, args_hmac,
        duration_ms, outcome, risk_flags, prev_hash, row_hash, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      chained.tenantId, chained.seq.toString(), chained.traceId, chained.actorId, chained.tokenId,
      chained.toolName, chained.argsHmac, chained.durationMs, chained.outcome, [...chained.riskFlags],
      chained.prevHash, hash, chained.createdAt,
    ],
  );
  // A trigger or rule can drop the row without an error.
  if (inserted.rowCount !== 1) throw new Error('the audit row was not inserted');
  const updated = await client.query(
    'UPDATE public.tenant_audit_heads SET last_seq = $2, head_hash = $3 WHERE tenant_id = $1',
    [event.tenantId, chained.seq.toString(), hash],
  );
  if (updated.rowCount !== 1) throw new Error('the audit head was not updated');
}

/** One event, in a transaction of its own, on this connection. */
export function appendAudit(client: pg.ClientBase, key: Buffer, event: AuditEvent): Promise<void> {
  return inTransaction(client, () => appendAuditInTransaction(client, key, event));
}

/** Appends one event in a transaction of its own. Any failure is AUDIT_UNAVAILABLE. */
export async function writeAudit(pool: pg.Pool, key: Buffer, event: AuditEvent): Promise<void> {
  try {
    await withPoolClient(pool, (client) => appendAudit(client, key, event));
  } catch (error) {
    throw new AuditUnavailableError(error);
  }
}

interface AuditRow {
  tenant_id: string;
  seq: string;
  trace_id: string;
  actor_id: string;
  token_id: string | null;
  tool_name: string;
  args_hmac: Buffer;
  duration_ms: number;
  outcome: string;
  risk_flags: string[];
  prev_hash: Buffer | null;
  row_hash: Buffer;
  created_at: string;
}

const COLUMNS = `tenant_id, seq, trace_id, actor_id, token_id, tool_name, args_hmac, duration_ms,
  outcome, risk_flags, prev_hash, row_hash,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    -- YYYY prints 1 BC as 0001, like 1 AD. Only such dates get the suffix, so no hash changes.
    || CASE WHEN EXTRACT(YEAR FROM created_at AT TIME ZONE 'UTC') < 1 THEN ' BC' ELSE '' END AS created_at`;

/** The newest rows of one tenant, oldest of them first. The token id is not returned. */
export async function recentAudit(db: Pick<pg.Pool, 'query'>, tenantId: string) {
  const { rows } = await db.query<AuditRow>(
    `SELECT ${COLUMNS} FROM public.audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT $2`,
    [tenantId, RECENT_LIMIT],
  );
  return rows.reverse().map((row) => ({
    seq: Number(row.seq),
    traceId: row.trace_id,
    actorId: row.actor_id,
    toolName: row.tool_name,
    argsHmac: row.args_hmac.toString('hex'),
    durationMs: row.duration_ms,
    outcome: row.outcome,
    riskFlags: row.risk_flags,
    prevHash: row.prev_hash?.toString('hex') ?? null,
    rowHash: row.row_hash.toString('hex'),
  }));
}

export type ChainCheck = { ok: true; length: number } | { ok: false; seq: number };

/**
 * Recomputes one tenant's chain and compares it with the head: every row of the tenant must be
 * linked and none may lie beyond the head. For tests and operators, not the request path.
 *
 * Not detected: deleting the newest rows and resetting the head to match. What is left is a
 * valid shorter chain, and only an anchor kept outside this database could tell them apart.
 */
export async function verifyChain(db: Pick<pg.ClientBase, 'query'>, key: Buffer, tenantId: string): Promise<ChainCheck> {
  // One statement, so one snapshot: a concurrent append is seen with its head or not at all.
  // A head with no rows gives one row with a null seq.
  const { rows: found } = await db.query<{ last_seq: string; head_hash: Buffer | null } & (AuditRow | { seq: null })>(
    `SELECT h.last_seq, h.head_hash, e.*
       FROM public.tenant_audit_heads h
       LEFT JOIN (SELECT ${COLUMNS} FROM public.audit_events WHERE tenant_id = $1) e ON true
      WHERE h.tenant_id = $1
      ORDER BY e.seq`,
    [tenantId],
  );
  const [end] = found;
  if (end === undefined) return { ok: false, seq: 0 };
  const rows = found.filter((row): row is (typeof found)[number] & AuditRow => row.seq !== null);
  let previous: Buffer | null = null;
  let seq = 0n;
  for (const row of rows) {
    seq += 1n;
    const expected = rowHash(key, {
      tenantId: row.tenant_id,
      seq: BigInt(row.seq),
      traceId: row.trace_id,
      actorId: row.actor_id,
      tokenId: row.token_id,
      toolName: row.tool_name,
      argsHmac: row.args_hmac,
      durationMs: row.duration_ms,
      outcome: row.outcome,
      riskFlags: row.risk_flags,
      prevHash: row.prev_hash,
      createdAt: row.created_at,
    });
    const linked = previous === null ? row.prev_hash === null : row.prev_hash?.equals(previous) === true;
    if (BigInt(row.seq) !== seq || !linked || !expected.equals(row.row_hash)) return { ok: false, seq: Number(seq) };
    previous = row.row_hash;
  }
  const atHead = previous === null ? end.head_hash === null : end.head_hash?.equals(previous) === true;
  // Fewer rows than the head counts, or more. The first seq where the two part is reported.
  const last = BigInt(end.last_seq);
  if (seq !== last || !atHead) return { ok: false, seq: Number((seq < last ? seq : last) + 1n) };
  return { ok: true, length: rows.length };
}
