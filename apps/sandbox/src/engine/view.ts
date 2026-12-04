import { bigintToSafeNumber, identityRegistryAbi, type Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger/browser';
import { ASSET_IDS, readGate } from '@arc-dvp/runner';
import { Buffer } from 'buffer';
import type { Abi, Address } from 'viem';
import { ACCOUNTS, type Who } from './accounts.js';
import type { SandboxChain } from './chain.js';

/** Everything the page shows, read fresh from the chain and the ledger. Amounts are bigint base units. */
export interface SandboxView {
  head: bigint;
  gate: { open: boolean; reason: string | null };
  holders: { who: Who; address: Address; kyc: boolean; chainBalance: bigint; ledgerBalance: bigint; usdc: bigint }[];
  /**
   * Latest 20 entries, newest first; `postings` as `CLASS:DIRECTION:AMOUNT` in posting order, comma-joined;
   * `lines` the same postings with their asset code and decimals, for display.
   */
  journal: { entryId: string; source: string; memo: string | null; postings: string; lines: JournalLine[] }[];
  /** Latest 10 snapshots, newest first; diffs from the snapshot's diff_payload (empty for a MATCH). */
  snapshots: { id: string; status: string; block: string; diffs: unknown[] }[];
  resolutions: number;
  /** The runner's staleness limit (cfg.maxStalenessBlocks): the gate closes when the last MATCH is older. */
  maxStalenessBlocks: bigint;
}

/** One posting, amount in the asset's base units. */
export interface JournalLine {
  cls: string;
  direction: string;
  amount: string;
  asset: string;
  decimals: number;
}

/** The wallets the balance table lists. */
export const HOLDERS = ['alice', 'bob', 'carol'] as const satisfies readonly Who[];

export interface ViewDeps {
  db: Db;
  cfg: Config;
  chain: SandboxChain;
}

/** Ledger balance of a holder as the reconciler compares it: tTBILL HOLDER_AVAILABLE + HOLDER_FROZEN. */
async function ledgerBalance(db: Db, cfg: Config, wallet: Address): Promise<bigint> {
  const r = await db.query<{ balance: string }>(
    `SELECT coalesce(sum(balance), 0)::text AS balance FROM account_balances
      WHERE chain_id = $1 AND asset_id = $2 AND class IN ('HOLDER_AVAILABLE', 'HOLDER_FROZEN') AND wallet = $3`,
    [BigInt(cfg.chainId).toString(10), ASSET_IDS.TTBILL, Buffer.from(wallet.slice(2), 'hex')],
  );
  return BigInt(r.rows[0]?.balance ?? '0');
}

const journalLine = (s: string): JournalLine => {
  const [cls = '', direction = '', amount = '', asset = '', decimals = '0'] = s.split(':');
  return { cls, direction, amount, asset, decimals: bigintToSafeNumber(BigInt(decimals)) };
};

export async function readView({ db, cfg, chain }: ViewDeps): Promise<SandboxView> {
  const chainKey = BigInt(cfg.chainId).toString(10);
  const head = await chain.head();
  const decision = await readGate(db, cfg, head);
  const holders = await Promise.all(
    HOLDERS.map(async (who) => {
      const address = ACCOUNTS[who].address;
      const kyc = (await chain.client.readContract({
        address: cfg.identityRegistry,
        abi: identityRegistryAbi as Abi,
        functionName: 'isVerified',
        args: [address],
      })) as boolean;
      return {
        who,
        address,
        kyc,
        chainBalance: await chain.balanceOf(address),
        ledgerBalance: await ledgerBalance(db, cfg, address),
        usdc: await chain.usdcBalanceOf(address),
      };
    }),
  );
  const journal = await db.query<{ entry_id: string; source: string; memo: string | null; postings: string; lines: string }>(
    `SELECT e.entry_id::text AS entry_id, e.source::text AS source, e.memo,
            string_agg(la.class || ':' || jp.direction || ':' || jp.amount, ',' ORDER BY jp.posting_id) AS postings,
            string_agg(la.class || ':' || jp.direction || ':' || jp.amount || ':' || a.code || ':' || a.decimals, ',' ORDER BY jp.posting_id) AS lines
       FROM journal_entries e JOIN journal_postings jp ON jp.entry_id = e.entry_id JOIN ledger_accounts la ON la.account_id = jp.account_id
       JOIN assets a ON a.asset_id = la.asset_id
      WHERE e.chain_id = $1 GROUP BY e.entry_id ORDER BY e.entry_id DESC LIMIT 20`,
    [chainKey],
  );
  const snapshots = await db.query<{ snapshot_id: string; status: string; block_number: string; diff_payload: { diffs?: unknown[] } | null }>(
    `SELECT snapshot_id::text AS snapshot_id, status::text AS status, block_number::text AS block_number, diff_payload
       FROM recon_snapshots WHERE chain_id = $1 ORDER BY snapshot_id DESC LIMIT 10`,
    [chainKey],
  );
  const resolutions = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM recon_resolutions r JOIN recon_snapshots s ON s.snapshot_id = r.snapshot_id WHERE s.chain_id = $1`,
    [chainKey],
  );
  return {
    head,
    gate: decision.open ? { open: true, reason: null } : { open: false, reason: decision.reason },
    holders,
    journal: journal.rows.map((r) => ({ entryId: r.entry_id, source: r.source, memo: r.memo, postings: r.postings, lines: r.lines.split(',').map(journalLine) })),
    snapshots: snapshots.rows.map((r) => ({ id: r.snapshot_id, status: r.status, block: r.block_number, diffs: r.diff_payload?.diffs ?? [] })),
    resolutions: bigintToSafeNumber(BigInt(resolutions.rows[0]?.n ?? '0')),
    maxStalenessBlocks: cfg.maxStalenessBlocks,
  };
}
