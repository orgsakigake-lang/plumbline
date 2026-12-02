/**
 * Break tooling (design spec §7 "simulate-break"): inject a controlled off-chain discrepancy, and resolve a
 * BREAK with a reversing entry plus an EIP-712 resolution signed by the ISSUER_ADMIN_ROLE holder (plan
 * decision 8). Both run under the per-chain run lock shared with the indexer and the reconciler, and fail
 * at once (ChainLockedError) when it is held.
 */
import { assertNumeric38, bigintToSafeNumber, ChainIdMismatchError, InvalidAmountError, roleRegistryAbi, type Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';
import { getAddress, keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex, type PublicClient, type TypedDataDefinition } from 'viem';
import { ASSET_IDS } from './indexer.js';
import { withChainLock } from './lock.js';
import type { AccountClass, AssetCode, PostingDraft } from './types.js';

export const ARC_MAINNET_CHAIN_ID = 5042;
/** Roles.ISSUER_ADMIN_ROLE in contracts/src/Roles.sol. */
export const ISSUER_ADMIN_ROLE: Hex = keccak256(toBytes('ISSUER_ADMIN_ROLE'));
export const ZERO_HASH: Hex = `0x${'00'.repeat(32)}`;
export const SIMULATE_BREAK_MEMO = 'simulate-break';

export class ChainLockedError extends Error {
  override name = 'ChainLockedError';
  constructor(chainId: number) {
    super(`chain ${chainId}: the run lock is held by another sync, reconcile or break-tooling run; try again when it finishes`);
  }
}
export class NoCheckpointError extends Error {
  override name = 'NoCheckpointError';
}
export class UnknownHolderError extends Error {
  override name = 'UnknownHolderError';
}
export class MainnetRefusedError extends Error {
  override name = 'MainnetRefusedError';
}
export class NothingToResolveError extends Error {
  override name = 'NothingToResolveError';
}
export class StaleSnapshotError extends Error {
  override name = 'StaleSnapshotError';
}
export class NotAuthorizedError extends Error {
  override name = 'NotAuthorizedError';
}
export class InvalidSignatureError extends Error {
  override name = 'InvalidSignatureError';
}
/** A MANUAL entry is newer than the MATCH an attestation would rely on: that MATCH no longer vouches for the ledger. */
export class LedgerChangedSinceMatchError extends Error {
  override name = 'LedgerChangedSinceMatchError';
}

export interface BreakDeps {
  db: Db;
  cfg: Config;
}
export interface ResolveDeps extends BreakDeps {
  /** A client for cfg.chainId; its chain id is asserted again before the hasRole read. */
  client: PublicClient;
}

const dec = (v: bigint): string => v.toString(10);
const buf = (h: Hex | Address): Buffer => Buffer.from(h.slice(2), 'hex');
const chainKey = (cfg: Config): string => BigInt(cfg.chainId).toString(10);

async function underLock<T>(deps: BreakDeps, fn: (s: Db) => Promise<T>): Promise<T> {
  const out = await withChainLock(deps.db, deps.cfg.chainId, fn);
  if (!out.locked) throw new ChainLockedError(deps.cfg.chainId);
  return out.result;
}

async function latestCheckpointBlock(s: Db, cfg: Config): Promise<bigint> {
  const r = await s.query<{ to_block: string }>('SELECT to_block FROM indexer_checkpoints WHERE chain_id = $1 ORDER BY to_block DESC LIMIT 1', [chainKey(cfg)]);
  const row = r.rows[0];
  if (row === undefined) throw new NoCheckpointError(`chain ${cfg.chainId}: no indexer checkpoint yet; run sync first`);
  return BigInt(row.to_block);
}

// ---- simulate-break -----------------------------------------------------------------------------

/**
 * Posts one balanced MANUAL ADJUSTMENT: DEBIT HOLDER_AVAILABLE(holder) / CREDIT SUSPENSE(null) in TTBILL for
 * `amount` base units, memo `simulate-break`, effective at the latest checkpoint's block. The ledger stays
 * internally valid but no longer matches the chain. The holder must already have a HOLDER_AVAILABLE account.
 * Refuses Arc mainnet (chain id 5042) unless allowMainnet is true.
 */
export async function simulateBreak(
  deps: BreakDeps,
  args: { holder: Address; amount: bigint; allowMainnet?: boolean },
): Promise<{ entryId: bigint; blockNumber: bigint }> {
  const { cfg } = deps;
  if (cfg.chainId === ARC_MAINNET_CHAIN_ID && args.allowMainnet !== true) {
    throw new MainnetRefusedError(
      `chain ${cfg.chainId} is Arc mainnet: simulate-break writes a deliberately false entry and closes the settlement gate; pass allowMainnet to proceed`,
    );
  }
  if (args.amount <= 0n) throw new InvalidAmountError('simulate-break amount must be at least 1 base unit');
  assertNumeric38(args.amount);
  const holder = getAddress(args.holder);
  const chain = chainKey(cfg);
  return underLock(deps, async (s) => {
    const block = await latestCheckpointBlock(s, cfg);
    return s.tx(async (c) => {
      const h = await c.query<{ account_id: string }>(
        `SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = $2 AND class = 'HOLDER_AVAILABLE' AND wallet = $3`,
        [chain, ASSET_IDS.TTBILL, buf(holder)],
      );
      const holderAccount = h.rows[0]?.account_id;
      if (holderAccount === undefined) throw new UnknownHolderError(`chain ${cfg.chainId}: ${holder} has no HOLDER_AVAILABLE tTBILL account in the ledger`);
      await c.query(
        `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block) VALUES ($1, $2, 'SUSPENSE', NULL, $3) ON CONFLICT DO NOTHING`,
        [chain, ASSET_IDS.TTBILL, dec(block)],
      );
      const sp = await c.query<{ account_id: string }>(
        `SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = $2 AND class = 'SUSPENSE' AND wallet IS NULL`,
        [chain, ASSET_IDS.TTBILL],
      );
      const suspense = sp.rows[0]?.account_id;
      if (suspense === undefined) throw new Error(`chain ${cfg.chainId}: SUSPENSE tTBILL account not found after insert`);
      const e = await c.query<{ entry_id: string }>(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo) VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, $3) RETURNING entry_id`,
        [chain, dec(block), SIMULATE_BREAK_MEMO],
      );
      const entryId = e.rows[0]!.entry_id;
      const ins = 'INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, $3, $4, $5)';
      await c.query(ins, [entryId, holderAccount, ASSET_IDS.TTBILL, 'DEBIT', dec(args.amount)]);
      await c.query(ins, [entryId, suspense, ASSET_IDS.TTBILL, 'CREDIT', dec(args.amount)]);
      return { entryId: BigInt(entryId), blockNumber: block };
    });
  });
}

// ---- resolution signature (plan decision 8) -------------------------------------------------------

const RESOLUTION_TYPES = {
  Resolution: [
    { name: 'snapshotId', type: 'uint256' },
    { name: 'note', type: 'string' },
    { name: 'adjustmentHash', type: 'bytes32' },
  ],
} as const;

export type ResolutionTypedData = TypedDataDefinition<typeof RESOLUTION_TYPES, 'Resolution'> & {
  message: { snapshotId: bigint; note: string; adjustmentHash: Hex };
};

/**
 * The EIP-712 Resolution the ISSUER_ADMIN_ROLE holder signs: domain {name "ArcTreasuryLedger", version "1",
 * chainId, verifyingContract: the RoleRegistry that authorises the signer}, type
 * Resolution(uint256 snapshotId,string note,bytes32 adjustmentHash). Binding the registry means a signature
 * cannot be replayed against another deployment on the same chain or checked against a swapped registry.
 * The same object is printed for signing (--print-typed-data) and used to recover the signer.
 */
export function resolutionTypedData(cfg: Config, args: { snapshotId: bigint; note: string; adjustmentHash: Hex }): ResolutionTypedData {
  return {
    domain: { name: 'ArcTreasuryLedger', version: '1', chainId: cfg.chainId, verifyingContract: cfg.roleRegistry },
    types: RESOLUTION_TYPES,
    primaryType: 'Resolution',
    message: { snapshotId: args.snapshotId, note: args.note, adjustmentHash: args.adjustmentHash },
  };
}

/** eth_signTypedData_v4 JSON (one line), bigints as decimal strings: the file `cast wallet sign --data --from-file` reads. */
export function resolutionTypedDataJson(td: ResolutionTypedData): string {
  return JSON.stringify(td, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString(10) : v));
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * keccak256 of the UTF-8 JSON array of the postings, each rendered as {asset, class, wallet, direction,
 * amount} in exactly that key order (wallet checksummed or null, amount a decimal string, no whitespace),
 * sorted by (asset, class, wallet, direction): code-unit string order, a null wallet before any address,
 * addresses compared in lower case. The sort is stable, so equal keys keep their input order.
 * 32 zero bytes when there are no postings.
 */
export function adjustmentHash(postings: PostingDraft[]): Hex {
  if (postings.length === 0) return ZERO_HASH;
  const walletKey = (w: Address | null): string => (w === null ? '' : w.toLowerCase());
  const sorted = [...postings].sort(
    (x, y) =>
      cmp(x.account.asset, y.account.asset) ||
      cmp(x.account.class, y.account.class) ||
      cmp(walletKey(x.account.wallet), walletKey(y.account.wallet)) ||
      cmp(x.direction, y.direction),
  );
  const rendered = sorted.map((p) => ({
    asset: p.account.asset,
    class: p.account.class,
    wallet: p.account.wallet === null ? null : getAddress(p.account.wallet),
    direction: p.direction,
    amount: dec(p.amount),
  }));
  return keccak256(toBytes(JSON.stringify(rendered)));
}

// ---- resolve-break ------------------------------------------------------------------------------

/** One planned reversing entry: the entry it reverses, that entry's memo, and the flipped postings. */
export interface PlannedReversal {
  reverses: bigint;
  memo: string;
  postings: PostingDraft[];
}
/**
 * What a resolution of `target` will write. ATTESTATION: a MATCH snapshot already follows the target BREAK,
 * so the ledger agrees with the chain and nothing is reversed (adjustmentHash = 32 zero bytes). REVERSAL:
 * no MATCH follows it; every unreversed MANUAL adjustment newer than the last MATCH gets one reversing entry, and the gate stays
 * CLOSED until the next reconcile returns MATCH (that reconcile is the check on the reversals).
 */
export interface ResolutionPlan {
  target: { snapshotId: bigint; block: bigint };
  mode: 'ATTESTATION' | 'REVERSAL';
  reason: string;
  reversals: PlannedReversal[];
  adjustmentHash: Hex;
}
interface AccountKey {
  accountId: string;
  assetId: number;
}
/** The plan plus, per reversal and posting, the ledger account the reversing posting goes to. */
interface InternalPlan {
  plan: ResolutionPlan;
  accounts: AccountKey[][];
}

const flip = (d: 'DEBIT' | 'CREDIT'): 'DEBIT' | 'CREDIT' => (d === 'DEBIT' ? 'CREDIT' : 'DEBIT');

/** Pure: the plan as human-readable lines (amounts as decimal strings; memos JSON-quoted so they stay on one line). */
export function formatResolutionPlan(plan: ResolutionPlan): string[] {
  const lines = [`resolution plan: BREAK snapshot ${dec(plan.target.snapshotId)} at block ${dec(plan.target.block)}`];
  if (plan.mode === 'ATTESTATION') {
    lines.push(`mode: attestation only, no journal entry: ${plan.reason}`);
  } else {
    lines.push(`mode: ${plan.reversals.length} reversal(s): ${plan.reason}`);
    plan.reversals.forEach((r, i) => {
      lines.push(`reversal ${i + 1}: reverses entry ${dec(r.reverses)} (memo ${JSON.stringify(r.memo)})`);
      for (const p of r.postings) {
        lines.push(`  asset=${p.account.asset} class=${p.account.class} wallet=${p.account.wallet ?? 'null'} direction=${p.direction} amount=${dec(p.amount)}`);
      }
    });
  }
  lines.push(`adjustmentHash: ${plan.adjustmentHash}`);
  return lines;
}

/**
 * Steps 1-4 of resolve-break, read-only, on the locked connection. The target is the latest BREAK of the
 * chain whatever snapshots follow it; it must not be resolved yet and must be `snapshotId`. If a MATCH
 * snapshot follows it, the plan is an attestation only, unless a MANUAL entry is newer than the ledger
 * high-water mark of the newest such MATCH (LedgerChangedSinceMatchError: reconcile first). Otherwise every MANUAL ADJUSTMENT that is neither a
 * reversal nor reversed, and is newer than the ledger high-water mark of the chain's latest MATCH (same
 * well-formedness rule; no MATCH counts as mark 0), gets one reversing entry (ascending entry_id), and the
 * hash covers the reversing postings of all of them, in creation order. Adjustments at or below that mark
 * belong to a ledger a MATCH found in agreement with the chain (e.g. an earlier cure): they stay.
 */
async function planResolution(s: Db, cfg: Config, snapshotId: bigint): Promise<InternalPlan> {
  const chain = chainKey(cfg);
  // The latest BREAK of the chain, whether a resolution covers it (a resolution covers its snapshot and
  // every earlier BREAK), and the newest MATCH after it, if any.
  const latest = await s.query<{ snapshot_id: string; block_number: string; resolved: boolean; match_after: string | null }>(
    `SELECT b.snapshot_id, b.block_number,
            EXISTS (SELECT 1 FROM recon_resolutions r JOIN recon_snapshots rs ON rs.snapshot_id = r.snapshot_id
                     WHERE rs.chain_id = b.chain_id AND r.snapshot_id >= b.snapshot_id) AS resolved,
            (SELECT max(m.snapshot_id)::text FROM recon_snapshots m
              WHERE m.chain_id = b.chain_id AND m.status = 'MATCH' AND m.snapshot_id > b.snapshot_id) AS match_after
       FROM recon_snapshots b
      WHERE b.chain_id = $1 AND b.status = 'BREAK'
      ORDER BY b.snapshot_id DESC LIMIT 1`,
    [chain],
  );
  const l = latest.rows[0];
  if (l === undefined) throw new NothingToResolveError(`chain ${cfg.chainId}: no BREAK snapshot to resolve`);
  if (l.resolved) throw new NothingToResolveError(`chain ${cfg.chainId}: the latest BREAK (snapshot ${l.snapshot_id}) is already resolved`);
  if (BigInt(l.snapshot_id) !== snapshotId) {
    throw new StaleSnapshotError(`chain ${cfg.chainId}: snapshot ${dec(snapshotId)} is not the latest unresolved BREAK (that is ${l.snapshot_id}); review the current break`);
  }
  const target = { snapshotId, block: BigInt(l.block_number) };
  if (l.match_after !== null) {
    // The MATCH vouches only for the ledger it saw: a MANUAL entry newer than its high-water mark (same
    // well-formedness rule as the settlement_gate view; a missing or malformed mark counts as 0) refuses.
    const changed = await s.query<{ id: string | null }>(
      `SELECT max(e.entry_id)::text AS id FROM journal_entries e
        WHERE e.chain_id = $1 AND e.source = 'MANUAL'
          AND e.entry_id > (SELECT CASE WHEN jsonb_typeof(m.checks -> 'ledgerHighWater') = 'string'
                                         AND (m.checks ->> 'ledgerHighWater') ~ '^[0-9]{1,18}$'
                                        THEN (m.checks ->> 'ledgerHighWater')::bigint ELSE 0 END
                              FROM recon_snapshots m WHERE m.snapshot_id = $2)`,
      [chain, l.match_after],
    );
    const newer = changed.rows[0]?.id ?? null;
    if (newer !== null) {
      throw new LedgerChangedSinceMatchError(
        `chain ${cfg.chainId}: MANUAL entry ${newer} is newer than MATCH snapshot ${l.match_after}, which follows BREAK ${l.snapshot_id}: ` +
          'that MATCH no longer vouches for the ledger; reconcile first, then resolve the latest BREAK',
      );
    }
    return {
      plan: {
        target,
        mode: 'ATTESTATION',
        reason: `MATCH snapshot ${l.match_after} follows BREAK ${l.snapshot_id}: the ledger already agrees with the chain`,
        reversals: [],
        adjustmentHash: ZERO_HASH,
      },
      accounts: [],
    };
  }
  const rows = await s.query<{ entry_id: string; memo: string; account_id: string; asset_id: number; code: AssetCode; class: AccountClass; wallet: Buffer | null; direction: 'DEBIT' | 'CREDIT'; amount: string }>(
    `SELECT e.entry_id, e.memo, jp.account_id, jp.asset_id, a.code, la.class::text AS class, la.wallet, jp.direction::text AS direction, jp.amount::text AS amount
       FROM journal_entries e
       JOIN journal_postings jp ON jp.entry_id = e.entry_id
       JOIN ledger_accounts la ON la.account_id = jp.account_id
       JOIN assets a ON a.asset_id = jp.asset_id
      WHERE e.chain_id = $1 AND e.source = 'MANUAL' AND e.entry_type = 'ADJUSTMENT' AND e.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = e.entry_id)
        AND e.entry_id > coalesce((
              SELECT CASE WHEN jsonb_typeof(m.checks -> 'ledgerHighWater') = 'string'
                           AND (m.checks ->> 'ledgerHighWater') ~ '^[0-9]{1,18}$'
                          THEN (m.checks ->> 'ledgerHighWater')::bigint ELSE 0 END
                FROM recon_snapshots m WHERE m.chain_id = $1 AND m.status = 'MATCH'
               ORDER BY m.snapshot_id DESC LIMIT 1), 0)
      ORDER BY e.entry_id, jp.posting_id`,
    [chain],
  );
  const reversals: PlannedReversal[] = [];
  const accounts: AccountKey[][] = [];
  for (const r of rows.rows) {
    const id = BigInt(r.entry_id);
    let rev = reversals[reversals.length - 1];
    if (rev === undefined || rev.reverses !== id) {
      rev = { reverses: id, memo: r.memo, postings: [] };
      reversals.push(rev);
      accounts.push([]);
    }
    rev.postings.push({
      account: { asset: r.code, class: r.class, wallet: r.wallet === null ? null : getAddress(`0x${r.wallet.toString('hex')}`) },
      direction: flip(r.direction),
      amount: BigInt(r.amount),
    });
    accounts[accounts.length - 1]!.push({ accountId: r.account_id, assetId: r.asset_id });
  }
  return {
    plan: {
      target,
      mode: 'REVERSAL',
      reason: `no MATCH snapshot follows BREAK ${l.snapshot_id}: the gate stays CLOSED until the next reconcile returns MATCH`,
      reversals,
      adjustmentHash: adjustmentHash(reversals.flatMap((r) => r.postings)),
    },
    accounts,
  };
}

/**
 * The plan and the typed data the operator must sign to resolve `snapshotId` with `note` (for
 * --print-typed-data). Built by the same planResolution + resolutionTypedData path resolveBreak verifies
 * against. Writes nothing.
 */
export async function prepareResolution(
  deps: BreakDeps,
  args: { snapshotId: bigint; note: string },
): Promise<{ plan: ResolutionPlan; typedData: ResolutionTypedData }> {
  return underLock(deps, async (s) => {
    const { plan } = await planResolution(s, deps.cfg, args.snapshotId);
    return { plan, typedData: resolutionTypedData(deps.cfg, { snapshotId: args.snapshotId, note: args.note, adjustmentHash: plan.adjustmentHash }) };
  });
}

/** prepareResolution's typed data alone. */
export async function resolutionToSign(deps: BreakDeps, args: { snapshotId: bigint; note: string }): Promise<ResolutionTypedData> {
  return (await prepareResolution(deps, args)).typedData;
}

/**
 * Resolves the latest unresolved BREAK: plans it (planResolution; reported through deps.onPlan before
 * anything else happens), recovers the EIP-712 signer, requires RoleRegistry.hasRole(ISSUER_ADMIN_ROLE,
 * signer) at the latest block, then in ONE transaction writes the reversing entries, if any (effective at
 * the latest checkpoint block), and the recon_resolutions row. Nothing is written if any step fails.
 */
export async function resolveBreak(
  deps: ResolveDeps & { onPlan?: ((plan: ResolutionPlan) => void) | undefined },
  args: { snapshotId: bigint; note: string; signature: Hex },
): Promise<{ resolutionId: bigint; adjustingEntryId: bigint | null; resolvedBy: Address }> {
  const { cfg, client } = deps;
  if (!/^0x[0-9a-fA-F]{130}$/.test(args.signature)) throw new InvalidSignatureError('signature must be 65 bytes of hex (0x + 130 hex digits)');
  const chain = chainKey(cfg);
  return underLock(deps, async (s) => {
    const { plan, accounts } = await planResolution(s, cfg, args.snapshotId);
    deps.onPlan?.(plan);
    const td = resolutionTypedData(cfg, { snapshotId: args.snapshotId, note: args.note, adjustmentHash: plan.adjustmentHash });
    let signer: Address;
    try {
      signer = await recoverTypedDataAddress({ ...td, signature: args.signature });
    } catch (err) {
      throw new InvalidSignatureError('signature does not recover to an address', { cause: err });
    }

    const actual = bigintToSafeNumber(BigInt(await client.getChainId()));
    if (actual !== cfg.chainId) throw new ChainIdMismatchError(cfg.chainId, actual);
    const authorised = await client.readContract({
      address: cfg.roleRegistry,
      abi: roleRegistryAbi,
      functionName: 'hasRole',
      args: [ISSUER_ADMIN_ROLE, signer],
      blockTag: 'latest',
    });
    if (authorised !== true) {
      throw new NotAuthorizedError(
        `recovered signer ${signer} does not hold ISSUER_ADMIN_ROLE in RoleRegistry ${cfg.roleRegistry} on chain ${cfg.chainId} ` +
          '(a signature by the issuer over different typed data also recovers to another address: print the typed data again and sign that)',
      );
    }

    const block = await latestCheckpointBlock(s, cfg);
    return s.tx(async (c) => {
      let adjustingEntryId: bigint | null = null;
      for (const [i, rev] of plan.reversals.entries()) {
        const e = await c.query<{ entry_id: string }>(
          `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, reverses_entry_id, memo)
           VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, $3, $4) RETURNING entry_id`,
          [chain, dec(block), dec(rev.reverses), `resolve-break: reverses entry ${dec(rev.reverses)} (snapshot ${dec(args.snapshotId)})`],
        );
        const entryId = e.rows[0]!.entry_id;
        for (const [j, p] of rev.postings.entries()) {
          const acct = accounts[i]![j]!;
          await c.query('INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, $3, $4, $5)', [
            entryId,
            acct.accountId,
            acct.assetId,
            p.direction,
            dec(p.amount),
          ]);
        }
        adjustingEntryId = BigInt(entryId);
      }
      const r = await c.query<{ resolution_id: string }>(
        `INSERT INTO recon_resolutions (snapshot_id, resolved_by, note, adjusting_entry_id, adjustment_hash, signature)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING resolution_id`,
        [dec(args.snapshotId), buf(signer), args.note, adjustingEntryId === null ? null : dec(adjustingEntryId), buf(plan.adjustmentHash), buf(args.signature)],
      );
      return { resolutionId: BigInt(r.rows[0]!.resolution_id), adjustingEntryId, resolvedBy: signer };
    });
  });
}
