import type { Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';
import type { Address, Hex, Log, PublicClient } from 'viem';
import { classifyTransaction } from './classify.js';
import { decodeLogs } from './decode.js';
import { withChainLock } from './lock.js';
import type { AccountRef, AssetCode, ChainEventRow, ClassifiedTx } from './types.js';

export interface SyncResult {
  fromBlock: bigint | null;
  toBlock: bigint | null;
  batches: number;
  entriesWritten: number;
  skipped: 'LOCKED' | 'NOTHING_TO_DO' | null;
}

export interface SyncDeps {
  db: Db;
  client: PublicClient;
  cfg: Config;
  runId: string;
  /** Test seam: replaces classifyTransaction (e.g. to inject a failure). */
  classify?: ((events: ChainEventRow[], cfg: Config) => ClassifiedTx) | undefined;
}

/** chain_config.start_block or an asset row in the database disagrees with the configuration. */
export class ConfigMismatchError extends Error {
  override name = 'ConfigMismatchError';
}
/** The stored hash of the last checkpoint's to_block is no longer the chain's hash at that height. */
export class ReorgDetectedError extends Error {
  override name = 'ReorgDetectedError';
}
/** The node returned a log outside the requested block range (or a block without a hash). Fail closed. */
export class RpcResponseError extends Error {
  override name = 'RpcResponseError';
}

/**
 * Fixed asset ids. assets.asset_id is a database-wide SMALLINT primary key, so these ids belong to the
 * one chain a database indexes (slice 1: one chain per database). ensureChainSetup refuses a database
 * whose ids 1-3 already describe another chain or other contracts (ConfigMismatchError).
 */
export const ASSET_IDS: Readonly<Record<AssetCode, number>> = { TTBILL: 1, USDC: 2, USDC_NATIVE: 3 };

const buf = (h: Hex | Address): Buffer => Buffer.from(h.slice(2), 'hex');
const dec = (v: bigint): string => v.toString(10);
const chainKey = (cfg: Config): string => BigInt(cfg.chainId).toString(10);

/**
 * Ensures the chain_config row and the three asset rows for cfg's chain exist and match cfg. Insert-only:
 * an existing row that differs throws ConfigMismatchError (the ledger is append-only; nothing is rewritten).
 */
export async function ensureChainSetup(db: Db, cfg: Config): Promise<void> {
  const chain = chainKey(cfg);
  const wanted: { id: number; code: AssetCode; address: Address | null; decimals: number }[] = [
    { id: ASSET_IDS.TTBILL, code: 'TTBILL', address: cfg.token, decimals: 6 },
    { id: ASSET_IDS.USDC, code: 'USDC', address: cfg.usdc, decimals: 6 },
    { id: ASSET_IDS.USDC_NATIVE, code: 'USDC_NATIVE', address: null, decimals: 18 },
  ];
  await db.tx(async (c) => {
    await c.query('INSERT INTO chain_config (chain_id, start_block) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      chain,
      dec(cfg.startBlock),
    ]);
    const cc = await c.query<{ start_block: string }>('SELECT start_block FROM chain_config WHERE chain_id = $1', [chain]);
    const stored = cc.rows[0]?.start_block;
    if (stored === undefined || BigInt(stored) !== cfg.startBlock) {
      throw new ConfigMismatchError(`chain ${chain}: chain_config.start_block is ${String(stored)}, config START_BLOCK is ${dec(cfg.startBlock)}`);
    }
    for (const a of wanted) {
      await c.query(
        `INSERT INTO assets (asset_id, chain_id, code, contract_address, decimals) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [a.id, chain, a.code, a.address === null ? null : buf(a.address), a.decimals],
      );
      const r = await c.query<{ asset_id: number; chain_id: string; code: string; contract_address: Buffer | null; decimals: number }>(
        'SELECT asset_id, chain_id, code, contract_address, decimals FROM assets WHERE asset_id = $1 OR (chain_id = $2 AND code = $3)',
        [a.id, chain, a.code],
      );
      const row = r.rows[0];
      const ok =
        r.rows.length === 1 &&
        row !== undefined &&
        row.asset_id === a.id &&
        row.chain_id === chain &&
        row.code === a.code &&
        row.decimals === a.decimals &&
        (a.address === null ? row.contract_address === null : row.contract_address !== null && row.contract_address.equals(buf(a.address)));
      if (!ok) throw new ConfigMismatchError(`chain ${chain}: assets row for ${a.code} (asset_id ${a.id}) does not match the configuration`);
    }
  });
}

/** The tracked emitters, in the order eth_getLogs receives them (a null nativeTransferLog is omitted). */
export function trackedAddresses(cfg: Config): Address[] {
  const all = [cfg.token, cfg.settlement, cfg.identityRegistry, cfg.roleRegistry, cfg.usdc, cfg.nativeTransferLog];
  return all.filter((a): a is Address => a !== null);
}

/**
 * eth_getLogs for [fromBlock, toBlock]. On an RPC error the range is halved and retried from the same
 * fromBlock; a single-block range that still fails rethrows. Returns the range actually fetched.
 */
export async function fetchLogs(
  client: PublicClient,
  cfg: Config,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<{ logs: Log[]; toBlock: bigint }> {
  const address = trackedAddresses(cfg);
  let end = toBlock;
  let logs: Log[];
  for (;;) {
    try {
      logs = await client.getLogs({ address, fromBlock, toBlock: end });
      break;
    } catch (err) {
      if (end === fromBlock) throw err;
      end = fromBlock + (end - fromBlock + 1n) / 2n - 1n; // the node refused the range: retry its first half
    }
  }
  for (const log of logs) {
    if (log.blockNumber === null || log.blockNumber < fromBlock || log.blockNumber > end) {
      throw new RpcResponseError(`eth_getLogs [${dec(fromBlock)}, ${dec(end)}] returned a log at block ${String(log.blockNumber)}`);
    }
  }
  return { logs, toBlock: end };
}

/** Decodes a range's logs (RemovedLogError / PendingLogError / UnknownEventError fail closed) and classifies each transaction. */
export function classifyRange(
  logs: Log[],
  cfg: Config,
  classify: (events: ChainEventRow[], cfg: Config) => ClassifiedTx = classifyTransaction,
): ClassifiedTx[] {
  const rows = decodeLogs(logs, cfg).sort((a, b) =>
    a.blockNumber !== b.blockNumber ? (a.blockNumber < b.blockNumber ? -1 : 1) : a.txIndex !== b.txIndex ? a.txIndex - b.txIndex : a.logIndex - b.logIndex,
  );
  const groups: ChainEventRow[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last[0]!.txHash === row.txHash) last.push(row);
    else groups.push([row]);
  }
  return groups.map((g) => classify(g, cfg));
}

export interface Batch {
  fromBlock: bigint;
  toBlock: bigint;
  toBlockHash: Hex;
  runId: string;
  txs: ClassifiedTx[];
}

/**
 * Commits one range in ONE transaction and returns the number of entries written.
 *
 * The checkpoint row is inserted first: it is the claim on [fromBlock, toBlock]. Its contiguity trigger
 * takes a per-chain transaction lock and checks from_block = MAX(to_block) + 1, so a second writer of
 * the same range (only possible if the run lock was bypassed) waits for the first and then fails on the
 * checkpoint, before touching any other table. The rest follows foreign-key order: chain_events,
 * settlements, ledger_accounts (get-or-create), journal_entries, journal_postings. No savepoints: the
 * ledger triggers do not support them. Any failure rolls the whole range back.
 */
export async function commitBatch(db: Db, cfg: Config, b: Batch): Promise<number> {
  const chain = chainKey(cfg);
  const entries = b.txs.flatMap((t) => t.entries);
  return db.tx(async (c) => {
    await c.query(
      `INSERT INTO indexer_checkpoints (chain_id, from_block, to_block, to_block_hash, entries_written, run_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [chain, dec(b.fromBlock), dec(b.toBlock), buf(b.toBlockHash), entries.length, b.runId],
    );

    for (const ev of b.txs.flatMap((t) => t.events)) {
      await c.query(
        `INSERT INTO chain_events (tx_hash, log_index, chain_id, block_number, tx_index, block_hash, address,
                                   event_name, topics, data, decoded)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          buf(ev.txHash), ev.logIndex, chain, dec(ev.blockNumber), ev.txIndex, buf(ev.blockHash), buf(ev.address),
          ev.eventName, ev.topics.map(buf), buf(ev.data), JSON.stringify(ev.decoded),
        ],
      );
    }

    for (const s of b.txs.flatMap((t) => t.settlements)) {
      await c.query(
        `INSERT INTO settlements (settlement_id, chain_id, status, seller, buyer, token_amount, usdc_amount, nonce,
                                  block_number, tx_index, log_index, tx_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          buf(s.settlementId), chain, s.status, buf(s.seller), buf(s.buyer),
          s.tokenAmount === null ? null : dec(s.tokenAmount), s.usdcAmount === null ? null : dec(s.usdcAmount), dec(s.nonce),
          dec(s.blockNumber), s.txIndex, s.logIndex, buf(s.txHash),
        ],
      );
    }

    // Accounts in order of first use; opened_at_block = the block of that first use.
    const accountIds = new Map<string, string>();
    const keyOf = (a: AccountRef): string => `${a.asset}|${a.class}|${a.wallet ?? ''}`;
    for (const e of entries) {
      for (const p of e.postings) {
        const k = keyOf(p.account);
        if (accountIds.has(k)) continue;
        const params = [chain, ASSET_IDS[p.account.asset], p.account.class, p.account.wallet === null ? null : buf(p.account.wallet)];
        await c.query(
          `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT DO NOTHING`,
          [...params, dec(e.anchor.blockNumber)],
        );
        const r = await c.query<{ account_id: string }>(
          `SELECT account_id FROM ledger_accounts
            WHERE chain_id = $1 AND asset_id = $2 AND class = $3 AND wallet IS NOT DISTINCT FROM $4::bytea`,
          params,
        );
        const id = r.rows[0]?.account_id;
        if (id === undefined) throw new Error(`ledger account ${k} on chain ${chain} not found after insert`);
        accountIds.set(k, id);
      }
    }

    for (const e of entries) {
      const a = e.anchor;
      const r = await c.query<{ entry_id: string }>(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, tx_index, log_index, tx_hash, block_hash,
                                      settlement_id, reason_code)
         VALUES ($1, 'CHAIN', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING entry_id`,
        [
          chain, e.entryType, dec(a.blockNumber), a.txIndex, a.logIndex, buf(a.txHash), buf(a.blockHash),
          e.settlementId === null ? null : buf(e.settlementId), e.reasonCode === null ? null : buf(e.reasonCode),
        ],
      );
      const entryId = r.rows[0]!.entry_id;
      for (const p of e.postings) {
        await c.query(
          'INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, $3, $4, $5)',
          [entryId, accountIds.get(keyOf(p.account)), ASSET_IDS[p.account.asset], p.direction, dec(p.amount)],
        );
      }
    }
    return entries.length;
  });
}

async function blockHash(client: PublicClient, blockNumber: bigint): Promise<Hex> {
  const block = await client.getBlock({ blockNumber });
  if (block.hash === null) throw new RpcResponseError(`block ${dec(blockNumber)} has no hash`);
  return block.hash;
}

/**
 * One indexer run (ADR-004). Under the per-chain run lock: ensures chain setup, reads the head once,
 * and commits ranges of at most cfg.logRangeSize blocks from the last checkpoint + 1 (or START_BLOCK)
 * up to head - FINALITY_DEPTH, one transaction per range. A range with no relevant logs still commits
 * its checkpoint. Any error stops the run: the failing range is rolled back, earlier ranges stay
 * committed, the lock is released and the error is rethrown.
 */
export async function runSync(deps: SyncDeps): Promise<SyncResult> {
  const { db, client, cfg, runId } = deps;
  const out = await withChainLock(db, cfg.chainId, async (s): Promise<SyncResult> => {
    await ensureChainSetup(s, cfg);
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const target = head - cfg.finalityDepth;

    const prev = await s.query<{ to_block: string; to_block_hash: Buffer }>(
      'SELECT to_block, to_block_hash FROM indexer_checkpoints WHERE chain_id = $1 ORDER BY to_block DESC LIMIT 1',
      [chainKey(cfg)],
    );
    const p = prev.rows[0];
    let last: { toBlock: bigint; hash: Hex } | null =
      p === undefined ? null : { toBlock: BigInt(p.to_block), hash: `0x${p.to_block_hash.toString('hex')}` };
    let next = last === null ? cfg.startBlock : last.toBlock + 1n;

    const result: SyncResult = { fromBlock: null, toBlock: null, batches: 0, entriesWritten: 0, skipped: null };
    let size = cfg.logRangeSize;
    while (next <= target) {
      // With FINALITY_DEPTH 0 (Arc: deterministic finality, a committed block is never reorganised) the
      // check is skipped; hashes are still stored so a later depth > 0 deployment can verify them.
      if (last !== null && cfg.finalityDepth > 0n) {
        const now = await blockHash(client, last.toBlock);
        if (now.toLowerCase() !== last.hash.toLowerCase()) {
          throw new ReorgDetectedError(
            `chain ${cfg.chainId}: block ${dec(last.toBlock)} was ${last.hash} at the last checkpoint, now ${now}`,
          );
        }
      }
      const wantTo = next + size - 1n < target ? next + size - 1n : target;
      const fetched = await fetchLogs(client, cfg, next, wantTo);
      size = fetched.toBlock - next + 1n; // keep a range the node accepted for the rest of the run
      const hash = await blockHash(client, fetched.toBlock);
      const txs = classifyRange(fetched.logs, cfg, deps.classify);
      const written = await commitBatch(s, cfg, { fromBlock: next, toBlock: fetched.toBlock, toBlockHash: hash, runId, txs });

      result.fromBlock ??= next;
      result.toBlock = fetched.toBlock;
      result.batches += 1;
      result.entriesWritten += written;
      last = { toBlock: fetched.toBlock, hash };
      next = fetched.toBlock + 1n;
    }
    if (result.batches === 0) result.skipped = 'NOTHING_TO_DO';
    return result;
  });
  if (!out.locked) return { fromBlock: null, toBlock: null, batches: 0, entriesWritten: 0, skipped: 'LOCKED' };
  return out.result;
}
