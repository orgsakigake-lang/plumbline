/// <reference types="vite/client" />
import './buffer-global.js'; // first: the runner and ledger expect a global Buffer
import { bigintToSafeNumber, InvalidAmountError, type Config } from '@arc-dvp/core';
import { migrateFrom, pgliteDb, PGLITE_OPTIONS, type Db, type Migration } from '@arc-dvp/ledger/browser';
import {
  errorKind,
  formatErrorSnapshot,
  formatErrorSnapshotFailure,
  formatReconcileResult,
  formatResolutionPlan,
  formatSyncResult,
  gateLine,
  InvalidSignatureError,
  LedgerChangedSinceMatchError,
  NotAuthorizedError,
  NoCheckpointError,
  NothingToResolveError,
  prepareResolution,
  readGate,
  recordErrorSnapshot,
  resolveBreak,
  runReconcile,
  runSync,
  simulateBreak,
  StaleSnapshotError,
  UnknownHolderError,
  type DiffPayload,
  type FormattedLine,
  type ReconResult,
  type ReconSkipped,
} from '@arc-dvp/runner';
import { PGlite } from '@electric-sql/pglite';
import { formatUnits, getAddress, type Hex } from 'viem';
import { ACCOUNTS, type Who } from './accounts.js';
import { bootChain, ChainRevertError, type SandboxChain } from './chain.js';
import { loadGenesis, SANDBOX_CHAIN_ID, type Genesis } from './genesis.js';
import { GateClosedError, TradeInputError } from './errors.js';
import { Mutex } from './mutex.js';
import { readView, type SandboxView } from './view.js';

export type { SandboxView } from './view.js';
export { GateClosedError, TradeInputError };

export interface ActionLine {
  text: string;
  kind: 'cmd' | 'out' | 'ok' | 'err';
}
export interface ActionResult {
  ok: boolean;
  lines: ActionLine[];
  txHash?: Hex;
}
export type CheckResult = ActionResult & { status: 'MATCH' | 'BREAK' | 'ERROR' };

export interface Sandbox {
  registerKyc(who: 'alice' | 'bob'): Promise<ActionResult>;
  mint(who: Who, amount: bigint): Promise<ActionResult>;
  trade(a: { seller: Who; buyer: Who; tokenAmount: bigint; usdcAmount: bigint }): Promise<ActionResult>;
  runCheck(): Promise<CheckResult>;
  breakBooks(holder: 'alice' | 'bob', amount: bigint): Promise<ActionResult>;
  signResolution(as: 'issuer' | 'outsider', note: string): Promise<ActionResult>;
  tamper(): Promise<ActionResult>;
  letTimePass(): Promise<ActionResult>;
  view(): Promise<SandboxView>;
  reset(): Promise<void>;
  /** Closes the ledger and drops the chain; every later call rejects. */
  close(): Promise<void>;
}

// The ledger's own SQL files, bundled as text by Vite (and by Vitest through the same transform).
export const MIGRATIONS: Migration[] = Object.entries(
  import.meta.glob<string>('../../../../packages/ledger/migrations/*.sql', { query: '?raw', import: 'default', eager: true }),
).map(([path, sql]) => ({ version: path.slice(path.lastIndexOf('/') + 1, -'.sql'.length), sql }));

const MULTICALL3 = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
const RUN_ID = 'sandbox';
const TOKEN_DECIMALS = 6;

export function sandboxConfig(g: Genesis): Config {
  return {
    chainId: SANDBOX_CHAIN_ID,
    rpcUrls: ['http://sandbox.invalid'], // never used: every runner call gets the in-memory client
    finalityDepth: 0n,
    startBlock: g.deploymentBlock,
    logRangeSize: 1000n,
    maxStalenessBlocks: 100n,
    databaseUrl: '',
    dbDriver: 'pg',
    token: g.addresses.token,
    settlement: g.addresses.settlement,
    identityRegistry: g.addresses.identityRegistry,
    roleRegistry: g.addresses.roleRegistry,
    usdc: g.addresses.usdc,
    nativeTransferLog: null,
    multicall3: MULTICALL3,
  };
}

interface World {
  chain: SandboxChain;
  pg: PGlite;
  db: Db;
}

/**
 * A fresh ledger from the build-time snapshot (scripts/build-ledger-snapshot.ts), which skips initdb and the
 * migrations. migrateFrom always runs on top: it applies only versions the snapshot lacks, so a stale
 * snapshot can never silently miss a migration.
 */
async function freshLedger(snapshot: Blob): Promise<{ pg: PGlite; db: Db }> {
  const pg = new PGlite({ ...PGLITE_OPTIONS, loadDataDir: snapshot });
  await pg.waitReady;
  const db = pgliteDb(pg);
  await migrateFrom(db, MIGRATIONS);
  return { pg, db };
}

/** Chain replay and ledger load run concurrently. */
async function bootWorld(g: Genesis, snapshot: Blob, onProgress?: SandboxOptions['onProgress']): Promise<World> {
  const [chain, ledger] = await Promise.all([
    bootChain(g).then((c) => (onProgress?.('chain'), c)),
    freshLedger(snapshot).then((l) => (onProgress?.('ledger'), l)),
  ]);
  return { chain, ...ledger };
}

export interface SandboxOptions {
  /**
   * The migrated-ledger snapshot's bytes. Default: read the generated file from disk (Node and Vitest).
   * The browser passes its own (a Vite `?url` import plus fetch).
   */
  loadSnapshot?: () => Promise<Blob>;
  /** Called as each half of the boot completes (the two run concurrently, so either order). */
  onProgress?: (stage: 'chain' | 'ledger') => void;
}

// Imported lazily so the browser bundle never loads node:fs.
const readSnapshotFile = async (): Promise<Blob> => (await import('./snapshot-node.js')).readSnapshotFile();

const NAMES: Record<Who, string> = {
  deployer: 'Deployer',
  adminSafe: 'Admin Safe',
  issuer: 'Issuer',
  agent: 'Settlement agent',
  officer: 'Compliance officer',
  alice: 'Alice',
  bob: 'Bob',
  carol: 'Carol',
  outsider: 'Outsider',
};
const tokens = (v: bigint) => `${formatUnits(v, TOKEN_DECIMALS)} tTBILL`;
const usdc = (v: bigint) => `${formatUnits(v, TOKEN_DECIMALS)} USDC`;
const cmd = (text: string): ActionLine => ({ text, kind: 'cmd' });
const out = (text: string): ActionLine => ({ text, kind: 'out' });
const ok = (text: string): ActionLine => ({ text, kind: 'ok' });
const err = (text: string): ActionLine => ({ text, kind: 'err' });
/** A runner line: stderr lines are shown as errors. */
const runnerLine = (l: FormattedLine): ActionLine => (l.stream === 'err' ? err(l.text) : out(l.text));

/** The runner's resolve-break refusals: shown to the visitor as a failed action, not thrown. */
const RESOLUTION_REFUSALS = [NotAuthorizedError, NothingToResolveError, StaleSnapshotError, LedgerChangedSinceMatchError, InvalidSignatureError];
/** simulate-break's refusals (bad amount, no checkpoint yet, holder unknown to the ledger): a failed action. */
const BREAK_REFUSALS = [InvalidAmountError, NoCheckpointError, UnknownHolderError];

export async function createSandbox(opts: SandboxOptions = {}): Promise<Sandbox> {
  const genesis = loadGenesis();
  const cfg = sandboxConfig(genesis);
  const mutex = new Mutex();
  const snapshot = await (opts.loadSnapshot ?? readSnapshotFile)(); // loaded once; reset() reuses it
  let current: World | null = await bootWorld(genesis, snapshot, opts.onProgress);
  const live = (): World => {
    if (current === null) throw new Error('sandbox: closed');
    return current;
  };

  const gate = async () => readGate(live().db, cfg, await live().chain.head());
  const gateResult = async (): Promise<ActionLine> => {
    const d = await gate();
    return d.open ? ok(gateLine(d)) : err(gateLine(d));
  };

  /** A chain write: a contract revert becomes a failed action carrying the decoded error name. */
  async function chainAction(title: string, write: () => Promise<Hex>, done: string): Promise<ActionResult> {
    try {
      const txHash = await write();
      return { ok: true, lines: [cmd(title), ok(`${done} (tx ${txHash})`)], txHash };
    } catch (e) {
      if (!(e instanceof ChainRevertError)) throw e;
      return { ok: false, lines: [cmd(title), err(`refused by the chain: ${e.message}`)] };
    }
  }

  /** The CLI's `run`: sync then reconcile, printed with the runner's own formatters (format.ts). */
  async function check(): Promise<CheckResult> {
    const { db, chain } = live();
    const lines: ActionLine[] = [cmd('Operator · Run check (sync, then reconcile)')];
    try {
      const s = await runSync({ db, client: chain.client, cfg, runId: RUN_ID });
      if (s.skipped === 'LOCKED') throw new Error('sync skipped: LOCKED'); // unreachable: one connection, under the mutex
      lines.push(runnerLine(formatSyncResult(s, cfg.chainId)));
    } catch (e) {
      // As the CLI does: report, then close the gate with an ERROR snapshot (best effort, never thrown).
      const message = e instanceof Error ? e.message : String(e); // the sandbox holds no secrets to scrub
      lines.push(err(`sync failed: ${message}`));
      let rec: ReconResult | ReconSkipped | null = null;
      try {
        rec = await recordErrorSnapshot({ db, cfg, runId: RUN_ID }, { check: 'sync', error: { kind: errorKind(e), message }, endpoint: 'sandbox' });
      } catch (recordErr) {
        lines.push(runnerLine(formatErrorSnapshotFailure(`${errorKind(recordErr)}: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`)));
      }
      if (rec !== null) lines.push(runnerLine(formatErrorSnapshot(rec, cfg.chainId)));
      lines.push(await gateResult());
      return { ok: false, status: 'ERROR', lines };
    }
    const r = await runReconcile({ db, cfg, runId: RUN_ID, clients: [{ client: chain.client, endpoint: 'sandbox' }] });
    if (!('snapshotId' in r)) throw new Error(`reconcile skipped: ${r.skipped}`); // unreachable: under the mutex, after a sync
    let payload: DiffPayload | null = null;
    if (r.status !== 'MATCH') {
      const p = await db.query<{ diff_payload: DiffPayload | null }>('SELECT diff_payload FROM recon_snapshots WHERE snapshot_id = $1', [r.snapshotId.toString(10)]);
      payload = p.rows[0]?.diff_payload ?? null;
    }
    const [status, ...rest] = formatReconcileResult(r, payload);
    lines.push(r.status === 'MATCH' ? ok(status!) : err(status!), ...rest.map(out));
    lines.push(await gateResult());
    return { ok: r.status !== 'ERROR', status: r.status, lines };
  }

  const sandbox: Sandbox = {
    registerKyc: (who) =>
      mutex.run(() =>
        chainAction(`Compliance officer · Register ${NAMES[who]} (KYC)`, () => live().chain.registerIdentity(ACCOUNTS[who].address), `${NAMES[who]} is KYC-verified`),
      ),

    mint: (who, amount) =>
      mutex.run(() => chainAction(`Issuer · Mint ${tokens(amount)} to ${NAMES[who]}`, () => live().chain.mint(ACCOUNTS[who].address, amount), `minted ${tokens(amount)}`)),

    trade: (a) =>
      mutex.run(async () => {
        if (a.tokenAmount <= 0n) throw new TradeInputError('the token amount must be more than zero');
        if (a.usdcAmount <= 0n) throw new TradeInputError('the USDC amount must be more than zero');
        const held = await live().chain.balanceOf(ACCOUNTS[a.seller].address);
        if (a.tokenAmount > held) throw new TradeInputError(`${NAMES[a.seller]} holds ${tokens(held)}, less than ${tokens(a.tokenAmount)}`);
        const d = await gate();
        if (!d.open) throw new GateClosedError(d.reason);
        return chainAction(
          `Settlement agent · Settle DvP: ${NAMES[a.seller]} sells ${tokens(a.tokenAmount)} to ${NAMES[a.buyer]} for ${usdc(a.usdcAmount)}`,
          () => live().chain.settle(a),
          'settled atomically',
        );
      }),

    runCheck: () => mutex.run(check),

    breakBooks: (holder, amount) =>
      mutex.run(async () => {
        const address = ACCOUNTS[holder].address;
        const title = cmd(`Operator · Break the books: ${amount.toString(10)} tTBILL base unit(s) off ${NAMES[holder]}'s ledger balance`);
        let r: { entryId: bigint; blockNumber: bigint };
        try {
          r = await simulateBreak({ db: live().db, cfg }, { holder: address, amount });
        } catch (e) {
          if (!BREAK_REFUSALS.some((C) => e instanceof C)) throw e;
          return { ok: false, lines: [title, err(`simulate-break refused: ${(e as Error).message}`)] };
        }
        return {
          ok: true,
          lines: [
            title,
            out(`simulate-break: entry ${r.entryId.toString(10)} at block ${r.blockNumber.toString(10)}: DEBIT HOLDER_AVAILABLE ${address} / CREDIT SUSPENSE, ${amount.toString(10)} tTBILL base unit(s)`),
            await gateResult(),
          ],
        };
      }),

    signResolution: (as, note) =>
      mutex.run(async () => {
        const { db, chain } = live();
        const signer = ACCOUNTS[as];
        const lines: ActionLine[] = [cmd(`${NAMES[as]} · Sign the resolution of the latest BREAK (${signer.address})`)];
        const target = await latestUnresolvedBreak(db, cfg);
        if (target === null) {
          lines.push(err('resolve-break: no unresolved BREAK to resolve'));
          return { ok: false, lines };
        }
        try {
          const { plan, typedData } = await prepareResolution({ db, cfg }, { snapshotId: target, note });
          lines.push(...formatResolutionPlan(plan).map(out));
          const signature = await signer.signTypedData(typedData);
          const r = await resolveBreak({ db, cfg, client: chain.client }, { snapshotId: target, note, signature });
          lines.push(
            ok(
              `resolve-break: resolution ${r.resolutionId.toString(10)} for snapshot ${target.toString(10)} signed by ${r.resolvedBy} (ISSUER_ADMIN_ROLE); ` +
                (r.adjustingEntryId === null ? 'no reversing entry (no unreversed adjustment)' : `reversing entry ${r.adjustingEntryId.toString(10)}`),
            ),
          );
          lines.push(await gateResult());
          return { ok: true, lines };
        } catch (e) {
          if (!RESOLUTION_REFUSALS.some((C) => e instanceof C)) throw e;
          lines.push(err(`resolve-break refused: ${(e as Error).message}`));
          lines.push(await gateResult());
          return { ok: false, lines };
        }
      }),

    tamper: () =>
      mutex.run(async () => {
        const sql = 'UPDATE journal_postings SET amount = amount + 1';
        const lines: ActionLine[] = [cmd(`Anyone with database access · ${sql}`)];
        const n = await live().db.query<{ n: string }>('SELECT count(*)::text AS n FROM journal_postings');
        if (n.rows[0]?.n === '0') {
          lines.push(err('the journal is empty: nothing to alter yet (run a check first)'));
          return { ok: false, lines };
        }
        try {
          await live().db.query(sql);
        } catch (e) {
          lines.push(err((e as Error).message));
          return { ok: false, lines };
        }
        lines.push(err('the UPDATE was accepted: the ledger did not protect its history'));
        return { ok: true, lines };
      }),

    letTimePass: () =>
      mutex.run(async () => {
        const blocks = cfg.maxStalenessBlocks + 1n;
        await live().chain.mine(bigintToSafeNumber(blocks));
        const gl = await gateResult();
        const hint = gl.kind === 'err' && gl.text.includes('stale:') ? [out('Run a check to reopen the gate.')] : [];
        return { ok: true, lines: [cmd(`Time · Let ${blocks.toString(10)} blocks pass`), out(`chain head is now ${(await live().chain.head()).toString(10)}`), gl, ...hint] };
      }),

    view: () => mutex.run(() => readView({ ...live(), cfg })),

    reset: () =>
      mutex.run(async () => {
        const old = live();
        // Boot the new world first, so a failed boot leaves the old one usable.
        current = await bootWorld(genesis, snapshot);
        await old.pg.close();
      }),

    close: () =>
      mutex.run(async () => {
        const old = current;
        current = null; // drops the chain; tevm holds no timers or handles
        if (old !== null && !old.pg.closed) await old.pg.close();
      }),
  };
  return sandbox;
}

/**
 * The latest unresolved BREAK, as the runner defines it (break.ts planResolution): the chain's newest BREAK
 * snapshot, unless a resolution of it or of a later snapshot exists. null when there is none.
 */
async function latestUnresolvedBreak(db: Db, cfg: Config): Promise<bigint | null> {
  const r = await db.query<{ snapshot_id: string; resolved: boolean }>(
    `SELECT b.snapshot_id::text AS snapshot_id,
            EXISTS (SELECT 1 FROM recon_resolutions r JOIN recon_snapshots rs ON rs.snapshot_id = r.snapshot_id
                     WHERE rs.chain_id = b.chain_id AND r.snapshot_id >= b.snapshot_id) AS resolved
       FROM recon_snapshots b
      WHERE b.chain_id = $1 AND b.status = 'BREAK'
      ORDER BY b.snapshot_id DESC LIMIT 1`,
    [BigInt(cfg.chainId).toString(10)],
  );
  const row = r.rows[0];
  return row === undefined || row.resolved ? null : BigInt(row.snapshot_id);
}
