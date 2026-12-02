/**
 * The settlement gate as the CLI reports it: the settlement_gate view (latest snapshot MATCH, no
 * unresolved BREAK, no MANUAL journal entry newer than the ledger high-water mark that MATCH recorded)
 * plus the staleness check against the chain head (design spec §7).
 */
import type { Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';

export type GateDecision = { open: true } | { open: false; reason: string };

export interface GateInputs {
  latest: { snapshotId: bigint; status: 'MATCH' | 'BREAK' | 'ERROR'; block: bigint } | null;
  /** The newest BREAK snapshot newer than every resolved one, if any. */
  unresolvedBreakId: bigint | null;
  /** The newest MANUAL entry of the chain newer than the latest snapshot's ledgerHighWater mark, if any. */
  manualEntryAfterMatch: bigint | null;
  head: bigint;
  maxStalenessBlocks: bigint;
}

const dec = (v: bigint): string => v.toString(10);

/** Pure: why the gate is closed, checked in order (first reason wins), or open. */
export function gateDecision(i: GateInputs): GateDecision {
  if (i.latest === null) return { open: false, reason: 'no reconciliation yet' };
  if (i.latest.status !== 'MATCH') {
    return { open: false, reason: `latest snapshot is ${i.latest.status} (id ${dec(i.latest.snapshotId)}, block ${dec(i.latest.block)})` };
  }
  if (i.unresolvedBreakId !== null) return { open: false, reason: `unresolved BREAK (id ${dec(i.unresolvedBreakId)})` };
  if (i.manualEntryAfterMatch !== null) {
    return { open: false, reason: `ledger changed since last MATCH (manual entry ${dec(i.manualEntryAfterMatch)})` };
  }
  if (i.head - i.latest.block > i.maxStalenessBlocks) {
    return { open: false, reason: `stale: last MATCH at block ${dec(i.latest.block)}, head ${dec(i.head)}, limit ${dec(i.maxStalenessBlocks)} blocks` };
  }
  return { open: true };
}

export function gateLine(d: GateDecision): string {
  return d.open ? 'gate: OPEN' : `gate: CLOSED — ${d.reason}`;
}

/**
 * Reads the inputs in one REPEATABLE READ, READ ONLY transaction and decides. Fails closed: if the
 * settlement_gate view says CLOSED while the decision would be OPEN, the gate is reported CLOSED.
 */
export async function readGate(db: Db, cfg: Config, head: bigint): Promise<GateDecision> {
  return (await readGateStatus(db, cfg, head)).decision;
}

export type LatestSnapshot = NonNullable<GateInputs['latest']>;

export interface StatusReport {
  chainId: number;
  gate: 'OPEN' | 'CLOSED';
  reason: string | null;
  head: string;
  maxStalenessBlocks: string;
  latest: { snapshotId: string; status: LatestSnapshot['status']; block: string } | null;
}

/** Pure: the public, read-only status document (`status` command). Integers are decimal strings. */
export function statusReport(a: {
  chainId: number;
  head: bigint;
  maxStalenessBlocks: bigint;
  decision: GateDecision;
  latest: LatestSnapshot | null;
}): StatusReport {
  return {
    chainId: a.chainId,
    gate: a.decision.open ? 'OPEN' : 'CLOSED',
    reason: a.decision.open ? null : a.decision.reason,
    head: dec(a.head),
    maxStalenessBlocks: dec(a.maxStalenessBlocks),
    latest: a.latest === null ? null : { snapshotId: dec(a.latest.snapshotId), status: a.latest.status, block: dec(a.latest.block) },
  };
}

/** readGate plus the latest snapshot it decided on (same transaction, same fail-closed rule). */
export async function readGateStatus(db: Db, cfg: Config, head: bigint): Promise<{ decision: GateDecision; latest: LatestSnapshot | null }> {
  const chain = BigInt(cfg.chainId).toString(10);
  const r = await db.tx(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const latest = await c.query<{ snapshot_id: string; status: 'MATCH' | 'BREAK' | 'ERROR'; block_number: string }>(
      'SELECT snapshot_id, status::text AS status, block_number FROM recon_snapshots WHERE chain_id = $1 ORDER BY snapshot_id DESC LIMIT 1',
      [chain],
    );
    const unresolved = await c.query<{ id: string | null }>(
      `SELECT max(b.snapshot_id)::text AS id FROM recon_snapshots b
        WHERE b.chain_id = $1 AND b.status = 'BREAK'
          AND b.snapshot_id > coalesce((SELECT max(r.snapshot_id) FROM recon_resolutions r
                                          JOIN recon_snapshots s ON s.snapshot_id = r.snapshot_id
                                         WHERE s.chain_id = $1), 0)`,
      [chain],
    );
    // Same well-formedness rule as the view: a mark that is not a string of 1-18 digits counts as 0.
    const manual = await c.query<{ id: string | null }>(
      `SELECT max(e.entry_id)::text AS id FROM journal_entries e
        WHERE e.chain_id = $1 AND e.source = 'MANUAL'
          AND e.entry_id > coalesce((
                SELECT CASE WHEN jsonb_typeof(s.checks -> 'ledgerHighWater') = 'string'
                             AND (s.checks ->> 'ledgerHighWater') ~ '^[0-9]{1,18}$'
                            THEN (s.checks ->> 'ledgerHighWater')::bigint ELSE 0 END
                  FROM recon_snapshots s WHERE s.chain_id = $1 ORDER BY s.snapshot_id DESC LIMIT 1), 0)`,
      [chain],
    );
    const view = await c.query<{ state: string }>('SELECT state FROM settlement_gate WHERE chain_id = $1', [chain]);
    return { latest: latest.rows[0], unresolved: unresolved.rows[0]?.id ?? null, manual: manual.rows[0]?.id ?? null, view: view.rows[0]?.state };
  });
  const latest: LatestSnapshot | null =
    r.latest === undefined ? null : { snapshotId: BigInt(r.latest.snapshot_id), status: r.latest.status, block: BigInt(r.latest.block_number) };
  const decision = gateDecision({
    latest,
    unresolvedBreakId: r.unresolved === null ? null : BigInt(r.unresolved),
    manualEntryAfterMatch: r.manual === null ? null : BigInt(r.manual),
    head,
    maxStalenessBlocks: cfg.maxStalenessBlocks,
  });
  if (decision.open && r.view !== 'OPEN') return { decision: { open: false, reason: `settlement_gate view is ${r.view ?? 'missing'}` }, latest };
  return { decision, latest };
}
