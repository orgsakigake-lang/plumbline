/**
 * `pnpm runner <command>`: sync, reconcile, run, gate, simulate-break, resolve-break.
 * Exit codes: 0 ok / gate OPEN, 1 usage or unexpected error (and refusals), 2 BREAK / gate CLOSED,
 * 3 ERROR (reconcile ERROR, sync failure, no RPC endpoint), 4 the chain run lock is held.
 * Output is line-oriented; amounts are decimal strings. Printed errors are sanitised: never a raw foreign
 * error message (viem messages embed the RPC URL), never DATABASE_URL, RPC endpoints only redacted.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  ChainIdMismatchError,
  ConfigError,
  firstWorkingClient,
  InvalidAmountError,
  loadConfig,
  NoWorkingRpcError,
  NUMERIC_38_MAX,
  parseBaseUnits,
  redactRpcUrl,
  type Config,
} from '@arc-dvp/core';
import { connect, type Db } from '@arc-dvp/ledger';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import {
  ChainLockedError,
  InvalidSignatureError,
  LedgerChangedSinceMatchError,
  MainnetRefusedError,
  NoCheckpointError,
  NotAuthorizedError,
  NothingToResolveError,
  formatResolutionPlan,
  prepareResolution,
  resolutionTypedDataJson,
  resolveBreak,
  simulateBreak,
  StaleSnapshotError,
  UnknownHolderError,
} from './break.js';
import { gateLine, readGate, readGateStatus, statusReport } from './gate.js';
import { ConfigMismatchError, ReorgDetectedError, RpcResponseError, runSync } from './indexer.js';
import { recordErrorSnapshot, runReconcile, type ReconResult, type ReconSkipped } from './reconcile.js';
import { ClassificationError, PendingLogError, RemovedLogError, UnknownEventError } from './types.js';

export class UsageError extends Error {
  override name = 'UsageError';
}

export const EXIT = { OK: 0, USAGE: 1, BREAK: 2, ERROR: 3, LOCKED: 4 } as const;

export type Command =
  | { name: 'help' }
  | { name: 'sync' }
  | { name: 'reconcile' }
  | { name: 'run' }
  | { name: 'gate' }
  | { name: 'status' }
  | { name: 'simulate-break'; holder: Address; amount: bigint; allowMainnet: boolean }
  | { name: 'resolve-break'; snapshotId: bigint; note: string; action: { kind: 'print' } | { kind: 'submit'; signature: Hex } };

export const USAGE = `usage: pnpm runner <command> [options]

Configuration comes from the environment (see README.md): CHAIN_ID, RPC_URLS, DATABASE_URL, DB_DRIVER,
contract addresses, START_BLOCK, FINALITY_DEPTH, LOG_RANGE_SIZE, MAX_STALENESS_BLOCKS.

commands:
  sync                 index new blocks into the ledger (a failure records an ERROR snapshot, as in run)
  reconcile            compare chain and ledger at the latest checkpoint; writes one snapshot
  run                  sync, then reconcile (a sync failure exits 3 after recording an ERROR snapshot at
                       the latest checkpoint, which closes the gate until the next good run)
  gate                 print "gate: OPEN" or "gate: CLOSED — <reason>" (includes the staleness check)
  status               print the gate, its reason, the chain head and the latest snapshot as one line of
                       JSON (read-only; exits 0 whatever the gate says, 3 if the chain head is unreadable)
  simulate-break --holder 0x... [--amount N] [--i-understand-this-is-mainnet]
                       post a MANUAL adjustment moving N (default 1) tTBILL base units from the holder's
                       ledger balance to SUSPENSE; the next reconcile must BREAK and close the gate.
                       Refused on Arc mainnet (chain id 5042) unless --i-understand-this-is-mainnet is
                       given: it writes a deliberately false entry into the book of record and closes the
                       settlement gate until an ISSUER_ADMIN_ROLE holder signs a resolution.
  resolve-break --snapshot N --note "..." --print-typed-data
                       print the EIP-712 typed data (JSON, stdout) to sign for the latest unresolved
                       BREAK, and the plan of what will be written (stderr): read it before signing.
                       If a MATCH already follows the BREAK, the resolution is an attestation only
                       (no journal entry). Writes nothing
  resolve-break --snapshot N --note "..." --signature 0x...
                       verify the signature (signer must hold ISSUER_ADMIN_ROLE on-chain), then post the
                       reversing entries and the resolution in one transaction

exit codes: 0 ok (gate OPEN), 1 usage or unexpected error, 2 BREAK (gate CLOSED), 3 ERROR, 4 run lock held`;

const OPTIONS = {
  help: { type: 'boolean' },
  holder: { type: 'string' },
  amount: { type: 'string' },
  'i-understand-this-is-mainnet': { type: 'boolean' },
  snapshot: { type: 'string' },
  note: { type: 'string' },
  'print-typed-data': { type: 'boolean' },
  signature: { type: 'string' },
} as const;
type OptionName = keyof typeof OPTIONS;

const ALLOWED: Record<string, readonly OptionName[]> = {
  sync: [],
  reconcile: [],
  run: [],
  gate: [],
  status: [],
  'simulate-break': ['holder', 'amount', 'i-understand-this-is-mainnet'],
  'resolve-break': ['snapshot', 'note', 'print-typed-data', 'signature'],
};

/** Pure: argv (without node and script) to a command. Throws UsageError. */
export function parseCli(argv: string[]): Command {
  let parsed: ReturnType<typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true; strict: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : 'invalid arguments');
  }
  const { values, positionals } = parsed;
  if (values.help === true || positionals.length === 0 || positionals[0] === 'help') return { name: 'help' };
  const name = positionals[0]!;
  const allowed = ALLOWED[name];
  if (allowed === undefined) throw new UsageError(`unknown command: ${name}`);
  if (positionals.length > 1) throw new UsageError(`${name}: unexpected argument ${positionals[1]!}`);
  for (const key of Object.keys(values) as OptionName[]) {
    if (!allowed.includes(key)) throw new UsageError(`${name}: option --${key} is not allowed`);
  }

  if (name === 'simulate-break') {
    const holder = values.holder;
    if (holder === undefined || !isAddress(holder, { strict: false })) throw new UsageError('simulate-break: --holder must be a 20-byte hex address');
    let amount = 1n;
    if (values.amount !== undefined) {
      try {
        amount = parseBaseUnits(values.amount);
      } catch {
        throw new UsageError('simulate-break: --amount must be a whole number of base units');
      }
      if (amount === 0n || amount > NUMERIC_38_MAX) throw new UsageError('simulate-break: --amount must be between 1 and 10^38 - 1 base units');
    }
    return { name, holder: getAddress(holder), amount, allowMainnet: values['i-understand-this-is-mainnet'] === true };
  }
  if (name === 'resolve-break') {
    const snap = values.snapshot;
    if (snap === undefined || !/^[1-9]\d*$/.test(snap)) throw new UsageError('resolve-break: --snapshot must be a snapshot id');
    const note = values.note;
    if (note === undefined || note.trim() === '') throw new UsageError('resolve-break: --note is required');
    const print = values['print-typed-data'] === true;
    const signature = values.signature;
    if (print === (signature !== undefined)) throw new UsageError('resolve-break: give exactly one of --print-typed-data or --signature');
    if (signature !== undefined && !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new UsageError('resolve-break: --signature must be 65 bytes of hex (0x + 130 hex digits)');
    return {
      name,
      snapshotId: BigInt(snap),
      note,
      action: signature === undefined ? { kind: 'print' } : { kind: 'submit', signature: signature as Hex },
    };
  }
  return { name: name as 'sync' | 'reconcile' | 'run' | 'gate' | 'status' };
}

/** Pure: exit code of a reconcile outcome. */
export function exitCodeFor(r: ReconResult | ReconSkipped): number {
  if ('skipped' in r) return r.skipped === 'LOCKED' ? EXIT.LOCKED : EXIT.ERROR;
  return r.status === 'MATCH' ? EXIT.OK : r.status === 'BREAK' ? EXIT.BREAK : EXIT.ERROR;
}

/** Pure: exit code of a thrown error. */
export function errorExitCode(err: unknown): number {
  if (err instanceof ChainLockedError) return EXIT.LOCKED;
  if (err instanceof NoWorkingRpcError) return EXIT.ERROR;
  return EXIT.USAGE;
}

/** Errors whose messages this codebase builds itself (no raw node or driver text). */
const OWN_ERRORS = [
  UsageError, ConfigError, NoWorkingRpcError, ChainIdMismatchError, InvalidAmountError,
  ChainLockedError, NoCheckpointError, UnknownHolderError, MainnetRefusedError, NothingToResolveError,
  StaleSnapshotError, NotAuthorizedError, InvalidSignatureError, LedgerChangedSinceMatchError,
  ConfigMismatchError, ReorgDetectedError, RpcResponseError,
  ClassificationError, PendingLogError, RemovedLogError, UnknownEventError,
];

/** A Postgres error (5-character SQLSTATE) raised by one of the ledger's own triggers ("ledger: ..." messages). */
function isLedgerDbError(err: unknown): err is Error & { code: string } {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && err.message.startsWith('ledger: ');
}

/**
 * Pure: a printable description of an error. Own messages are kept; a Postgres error raised by the ledger's
 * triggers keeps its "ledger: ..." message (stable text the migrations write, no secrets); foreign ones
 * become name + code. Secrets are scrubbed in every case.
 */
export function sanitizeError(err: unknown, secrets: string[]): string {
  let text: string;
  if (err instanceof Error && OWN_ERRORS.some((C) => err instanceof C)) {
    text = `${err.name}: ${err.message}`;
  } else {
    const name = err instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : 'UnknownError';
    const code = (err as { code?: unknown } | null)?.code;
    const codeText = typeof code === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(code) ? ` code=${code}` : typeof code === 'number' && `${code}`.length <= 12 ? ` code=${code}` : '';
    text = isLedgerDbError(err) ? `${name}${codeText}: ${err.message}` : `${name}${codeText}`;
  }
  for (const s of secrets) if (s !== '') text = text.split(s).join('<redacted>');
  return text;
}

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

function runIdFrom(env: Record<string, string | undefined>, command: string): string {
  const gh = env['GITHUB_RUN_ID'];
  if (gh !== undefined && /^\d{1,20}$/.test(gh)) return `gh-${gh}-${/^\d{1,6}$/.test(env['GITHUB_RUN_ATTEMPT'] ?? '') ? env['GITHUB_RUN_ATTEMPT']! : '1'}-${command}`;
  return `cli-${command}-${randomUUID()}`;
}

interface Ctx {
  cfg: Config;
  db: Db;
  io: Io;
  runId: string;
  secrets: string[];
}

async function doSync(ctx: Ctx): Promise<number> {
  let endpoint = '<none>';
  try {
    const { client, url } = await firstWorkingClient(ctx.cfg);
    endpoint = redactRpcUrl(url);
    const r = await runSync({ db: ctx.db, client, cfg: ctx.cfg, runId: ctx.runId });
    if (r.skipped === 'LOCKED') {
      ctx.io.err(`sync: ${new ChainLockedError(ctx.cfg.chainId).message}`);
      return EXIT.LOCKED;
    }
    if (r.skipped === 'NOTHING_TO_DO') ctx.io.out('sync: nothing to do (already at head - FINALITY_DEPTH)');
    else ctx.io.out(`sync: indexed blocks ${r.fromBlock!.toString(10)}..${r.toBlock!.toString(10)} in ${r.batches} batch(es), ${r.entriesWritten} journal entries`);
    return EXIT.OK;
  } catch (err) {
    const message = sanitizeError(err, ctx.secrets);
    ctx.io.err(`sync failed: ${message}`);
    await recordSyncFailure(ctx, err, message, endpoint);
    return EXIT.ERROR;
  }
}

/**
 * A failed sync closes the gate: an ERROR snapshot at the latest checkpoint (recordErrorSnapshot, under the
 * chain lock the failed sync has already released). Best effort on top of exit 3: a failure to record is
 * reported, never hidden, and the exit code stays 3.
 */
async function recordSyncFailure(ctx: Ctx, err: unknown, message: string, endpoint: string): Promise<void> {
  const kind = err instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : 'UnknownError';
  let r: ReconResult | ReconSkipped;
  try {
    r = await recordErrorSnapshot({ db: ctx.db, cfg: ctx.cfg, runId: ctx.runId }, { check: 'sync', error: { kind, message }, endpoint });
  } catch (recordErr) {
    ctx.io.err(`sync: could not record an ERROR snapshot: ${sanitizeError(recordErr, ctx.secrets)}`);
    return;
  }
  if ('skipped' in r) {
    if (r.skipped === 'NO_CHECKPOINT') ctx.io.out('sync: no indexer checkpoint yet: no ERROR snapshot written (nothing to anchor it to)');
    else ctx.io.err(`sync: could not record an ERROR snapshot: ${new ChainLockedError(ctx.cfg.chainId).message}`);
    return;
  }
  ctx.io.out(`sync: ERROR snapshot ${r.snapshotId.toString(10)} at block ${r.block.toString(10)} (gate CLOSED until the next good run)`);
}

interface Diff {
  check: string;
  wallet?: string;
  settlementId?: string;
  asset?: string;
  class?: string;
  field: string;
  onchain: string | null;
  ledger: string | null;
}

async function doReconcile(ctx: Ctx): Promise<number> {
  let r: ReconResult | ReconSkipped;
  try {
    r = await runReconcile({ db: ctx.db, cfg: ctx.cfg, runId: ctx.runId });
  } catch (err) {
    ctx.io.err(`reconcile failed: ${sanitizeError(err, ctx.secrets)}`);
    return EXIT.ERROR;
  }
  if ('skipped' in r) {
    if (r.skipped === 'LOCKED') ctx.io.err(`reconcile: ${new ChainLockedError(ctx.cfg.chainId).message}`);
    else ctx.io.err('reconcile: no indexer checkpoint yet; nothing reconciled (run sync first)');
    return exitCodeFor(r);
  }
  ctx.io.out(`reconcile: ${r.status} at block ${r.block.toString(10)} (snapshot ${r.snapshotId.toString(10)})`);
  if (r.status !== 'MATCH') {
    const p = await ctx.db.query<{ diff_payload: { diffs?: Diff[]; error?: { kind: string; message: string } } | null }>(
      'SELECT diff_payload FROM recon_snapshots WHERE snapshot_id = $1',
      [r.snapshotId.toString(10)],
    );
    const payload = p.rows[0]?.diff_payload ?? null;
    for (const d of payload?.diffs ?? []) {
      const where = [d.wallet, d.settlementId, d.asset, d.class].filter((x) => x !== undefined).join(' ');
      ctx.io.out(`  diff: ${d.check}${where === '' ? '' : ` ${where}`} ${d.field}: onchain=${d.onchain ?? '-'} ledger=${d.ledger ?? '-'}`);
    }
    // The stored error is already sanitised by the reconciler; scrub configured secrets once more anyway.
    if (payload?.error !== undefined) {
      let text = `${payload.error.kind}: ${payload.error.message}`;
      for (const s of ctx.secrets) if (s !== '') text = text.split(s).join('<redacted>');
      ctx.io.out(`  error: ${text}`);
    }
  }
  for (const w of r.warnings) ctx.io.out(`  warning: ${w}`);
  return exitCodeFor(r);
}

async function dispatch(cmd: Exclude<Command, { name: 'help' }>, ctx: Ctx): Promise<number> {
  const { cfg, db, io } = ctx;
  switch (cmd.name) {
    case 'sync':
      return doSync(ctx);
    case 'reconcile':
      return doReconcile(ctx);
    case 'run': {
      const s = await doSync(ctx);
      return s === EXIT.OK ? doReconcile(ctx) : s;
    }
    case 'gate': {
      let head: bigint;
      try {
        const { client } = await firstWorkingClient(cfg);
        head = await client.getBlockNumber({ cacheTime: 0 });
      } catch (err) {
        io.err(`gate: cannot read the chain head: ${sanitizeError(err, ctx.secrets)}`);
        return EXIT.ERROR;
      }
      const d = await readGate(db, cfg, head);
      io.out(gateLine(d));
      return d.open ? EXIT.OK : EXIT.BREAK;
    }
    case 'status': {
      let head: bigint;
      try {
        const { client } = await firstWorkingClient(cfg);
        head = await client.getBlockNumber({ cacheTime: 0 });
      } catch (err) {
        io.err(`status: cannot read the chain head: ${sanitizeError(err, ctx.secrets)}`);
        return EXIT.ERROR;
      }
      const s = await readGateStatus(db, cfg, head);
      io.out(JSON.stringify(statusReport({ chainId: cfg.chainId, head, maxStalenessBlocks: cfg.maxStalenessBlocks, ...s })));
      return EXIT.OK;
    }
    case 'simulate-break': {
      const r = await simulateBreak({ db, cfg }, { holder: cmd.holder, amount: cmd.amount, allowMainnet: cmd.allowMainnet });
      io.out(
        `simulate-break: entry ${r.entryId.toString(10)} at block ${r.blockNumber.toString(10)}: DEBIT HOLDER_AVAILABLE ${cmd.holder} / CREDIT SUSPENSE, ${cmd.amount.toString(10)} tTBILL base unit(s)`,
      );
      return EXIT.OK;
    }
    case 'resolve-break': {
      if (cmd.action.kind === 'print') {
        // The plan (what will be written) goes to stderr for the operator to read; stdout carries only the
        // signable JSON, so it can be redirected to a file for `cast wallet sign --data --from-file`.
        const { plan, typedData } = await prepareResolution({ db, cfg }, { snapshotId: cmd.snapshotId, note: cmd.note });
        for (const line of formatResolutionPlan(plan)) io.err(line);
        io.out(resolutionTypedDataJson(typedData));
        return EXIT.OK;
      }
      const { client } = await firstWorkingClient(cfg);
      const onPlan = (plan: Parameters<typeof formatResolutionPlan>[0]): void => {
        for (const line of formatResolutionPlan(plan)) io.err(line);
      };
      const r = await resolveBreak({ db, cfg, client, onPlan }, { snapshotId: cmd.snapshotId, note: cmd.note, signature: cmd.action.signature });
      io.out(
        `resolve-break: resolution ${r.resolutionId.toString(10)} for snapshot ${cmd.snapshotId.toString(10)} signed by ${r.resolvedBy} (ISSUER_ADMIN_ROLE); ` +
          (r.adjustingEntryId === null ? 'no reversing entry (no unreversed adjustment)' : `reversing entry ${r.adjustingEntryId.toString(10)}`),
      );
      return EXIT.OK;
    }
  }
}

/** The CLI. Returns the exit code; never throws. */
export async function main(argv: string[], env: Record<string, string | undefined>, io: Io): Promise<number> {
  let cmd: Command;
  try {
    cmd = parseCli(argv);
  } catch (err) {
    io.err(`error: ${sanitizeError(err, [])}`);
    io.err(USAGE);
    return EXIT.USAGE;
  }
  if (cmd.name === 'help') {
    io.out(USAGE);
    return EXIT.OK;
  }
  let cfg: Config;
  try {
    cfg = loadConfig(env);
  } catch (err) {
    io.err(`error: ${sanitizeError(err, [])}`);
    return EXIT.USAGE;
  }
  const secrets = [cfg.databaseUrl, ...cfg.rpcUrls];
  const db = connect(cfg.databaseUrl, cfg.dbDriver);
  try {
    return await dispatch(cmd, { cfg, db, io, runId: runIdFrom(env, cmd.name), secrets });
  } catch (err) {
    io.err(`error: ${sanitizeError(err, secrets)}`);
    return errorExitCode(err);
  } finally {
    await db.end();
  }
}
