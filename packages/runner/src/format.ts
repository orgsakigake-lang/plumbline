/**
 * Pure: the runner's results as the printable lines the CLI writes (and the in-browser sandbox shows).
 * `stream` says where the CLI prints a line: stdout ('out') or stderr ('err').
 */
import { ChainLockedError } from './break.js';
import type { SyncResult } from './indexer.js';
import type { ReconResult, ReconSkipped } from './reconcile.js';

export interface FormattedLine {
  stream: 'out' | 'err';
  text: string;
}

/** The stored diff_payload of a snapshot, as far as the formatter reads it. */
export interface DiffPayload {
  diffs?: {
    check: string;
    wallet?: string;
    settlementId?: string;
    asset?: string;
    class?: string;
    field: string;
    onchain: string | null;
    ledger: string | null;
  }[];
  error?: { kind: string; message: string };
}

const dec = (v: bigint): string => v.toString(10);

/** An error's name when it is a plain identifier (at most 64 chars), else 'UnknownError': safe to store. */
export function errorKind(err: unknown): string {
  return err instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : 'UnknownError';
}

/** One sync run's outcome. */
export function formatSyncResult(r: SyncResult, chainId: number): FormattedLine {
  if (r.skipped === 'LOCKED') return { stream: 'err', text: `sync: ${new ChainLockedError(chainId).message}` };
  if (r.skipped === 'NOTHING_TO_DO') return { stream: 'out', text: 'sync: nothing to do (already at head - FINALITY_DEPTH)' };
  return { stream: 'out', text: `sync: indexed blocks ${dec(r.fromBlock!)}..${dec(r.toBlock!)} in ${r.batches} batch(es), ${r.entriesWritten} journal entries` };
}

/** The outcome of recording an ERROR snapshot after a failed sync (recordErrorSnapshot). */
export function formatErrorSnapshot(r: ReconResult | ReconSkipped, chainId: number): FormattedLine {
  if ('skipped' in r) {
    if (r.skipped === 'NO_CHECKPOINT') return { stream: 'out', text: 'sync: no indexer checkpoint yet: no ERROR snapshot written (nothing to anchor it to)' };
    return { stream: 'err', text: `sync: could not record an ERROR snapshot: ${new ChainLockedError(chainId).message}` };
  }
  return { stream: 'out', text: `sync: ERROR snapshot ${dec(r.snapshotId)} at block ${dec(r.block)} (gate CLOSED until the next good run)` };
}

/** recordErrorSnapshot itself threw; `message` must already be sanitised. */
export function formatErrorSnapshotFailure(message: string): FormattedLine {
  return { stream: 'err', text: `sync: could not record an ERROR snapshot: ${message}` };
}

/**
 * A reconcile result, then (unless MATCH) the snapshot's diffs and stored error, then the warnings. All on
 * stdout. `payload` is the snapshot's diff_payload (null when MATCH or absent); `secrets` are scrubbed from
 * the stored error once more.
 */
export function formatReconcileResult(r: ReconResult, payload: DiffPayload | null, secrets: string[] = []): string[] {
  const lines = [`reconcile: ${r.status} at block ${dec(r.block)} (snapshot ${dec(r.snapshotId)})`];
  if (r.status !== 'MATCH') {
    for (const d of payload?.diffs ?? []) {
      const where = [d.wallet, d.settlementId, d.asset, d.class].filter((x) => x !== undefined).join(' ');
      lines.push(`  diff: ${d.check}${where === '' ? '' : ` ${where}`} ${d.field}: onchain=${d.onchain ?? '-'} ledger=${d.ledger ?? '-'}`);
    }
    if (payload?.error !== undefined) {
      let text = `${payload.error.kind}: ${payload.error.message}`;
      for (const s of secrets) if (s !== '') text = text.split(s).join('<redacted>');
      lines.push(`  error: ${text}`);
    }
  }
  for (const w of r.warnings) lines.push(`  warning: ${w}`);
  return lines;
}
