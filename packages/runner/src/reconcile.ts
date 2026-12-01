import { bigintToSafeNumber, ChainIdMismatchError, createVerifiedClient, multicall3Abi, redactRpcUrl, treasuryTokenAbi, erc20Abi, type Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';
import { encodeFunctionData, getAddress, hexToBigInt, type Address, type Hex, type PublicClient } from 'viem';
import { withChainLock } from './lock.js';
import type { AccountClass } from './types.js';

export interface ReconResult {
  snapshotId: bigint;
  status: 'MATCH' | 'BREAK' | 'ERROR';
  block: bigint;
  warnings: string[];
}
export interface ReconSkipped {
  skipped: 'LOCKED' | 'NO_CHECKPOINT';
}
/** An RPC client and its REDACTED url (redactRpcUrl): the only form of the url that is ever stored. */
export interface ReconEndpoint {
  client: PublicClient;
  endpoint: string;
}
export interface ReconDeps {
  db: Db;
  cfg: Config;
  runId: string;
  /** Ordered endpoints; when omitted, built from cfg.rpcUrls with createVerifiedClient (chain id asserted). */
  clients?: ReconEndpoint[] | undefined;
}

/** One difference between chain and ledger. Amounts are decimal strings; wallets checksummed. */
export interface ReconDiff {
  check: string;
  wallet?: Address;
  settlementId?: Hex;
  asset?: string;
  class?: string;
  field: string;
  onchain: string | null;
  ledger: string | null;
}

/** Calls per Multicall3.aggregate3 eth_call. */
export const MULTICALL_CHUNK = 200;

/** Block B's hash at the endpoint differs from the hash stored with the checkpoint. */
export class BlockHashMismatchError extends Error {
  override name = 'BlockHashMismatch';
}
/** A Multicall3 sub-call failed or returned data that is not exactly one ABI word. Never read as zero. */
export class MulticallDecodeError extends Error {
  override name = 'MulticallDecodeError';
}
/** The node answered with something structurally wrong (e.g. a block without a hash). */
export class ReconRpcResponseError extends Error {
  override name = 'ReconRpcResponseError';
}
/** Errors whose messages this module builds itself (no URLs, no raw node text): safe to store. */
const OWN_ERRORS = [BlockHashMismatchError, MulticallDecodeError, ReconRpcResponseError];

const dec = (v: bigint): string => v.toString(10);
const hexOf = (b: Buffer): Hex => `0x${b.toString('hex')}`;
const HOLDER_CLASSES: readonly AccountClass[] = ['HOLDER_AVAILABLE', 'HOLDER_FROZEN'];
const NON_NEGATIVE_CLASSES: readonly AccountClass[] = ['HOLDER_AVAILABLE', 'HOLDER_FROZEN', 'SETTLEMENT_CONTRACT'];
/** Classes that never hold tTBILL: a non-zero tTBILL balance in one of them is a break. */
const NON_HOLDER_CLASSES: readonly AccountClass[] = ['EXTERNAL_CASH', 'EXTERNAL_NATIVE', 'SETTLEMENT_CONTRACT'];

/**
 * A short, storable description of an error: its name, a short code if it has one, and where it happened.
 * Never the raw message of a foreign error (viem messages embed the full, possibly keyed, RPC URL).
 */
function describe(err: unknown, where: string): { kind: string; message: string } {
  const kind = err instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : 'UnknownError';
  if (OWN_ERRORS.some((C) => err instanceof C)) return { kind, message: `${(err as Error).message} (${where})` };
  const code = (err as { code?: unknown } | null)?.code;
  const codeText =
    typeof code === 'number' && `${code}`.length <= 12 ? ` code=${code}` : typeof code === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(code) ? ` code=${code}` : '';
  return { kind, message: `${kind}${codeText} at ${where}` };
}

// ---- ledger side --------------------------------------------------------------------------------

export interface LedgerAccount {
  cls: AccountClass;
  asset: string;
  wallet: Address | null;
  balance: bigint;
}
export interface SettlementCheckRow {
  settlement_id: Buffer;
  token_amount: string | null;
  usdc_amount: string | null;
  delivery_n: string;
  payment_n: string;
  delivery_amount: string;
  payment_amount: string;
  delivery_foreign: string;
  payment_foreign: string;
}
export interface OrphanRow {
  settlement_id: Buffer | null;
  entry_type: 'DVP_DELIVERY' | 'DVP_PAYMENT';
  n: string;
}
export interface LedgerSnapshot {
  accounts: LedgerAccount[];
  settlements: SettlementCheckRow[];
  orphans: OrphanRow[];
  trial: { code: string; net: string }[];
  /** Max entry_id of the chain visible to this read (decimal string, "0" when none): the ledger high-water mark. */
  highWater: string;
}

/** The whole ledger side as of B, in one REPEATABLE READ, READ ONLY transaction (one consistent snapshot). */
async function readLedger(s: Db, chain: string, B: bigint): Promise<LedgerSnapshot> {
  return s.tx(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const p = [chain, dec(B)];
    // Every account of the chain, with its balance as of B (accounts with no posting at or before B
    // report 0). The holder set is taken from these rows: any wallet with a HOLDER_* account.
    const bal = await c.query<{ class: AccountClass; code: string; wallet: Buffer | null; balance: string }>(
      `SELECT b.class::text AS class, a.code, b.wallet, b.balance::text AS balance
         FROM public.balances_as_of($1, $2) b JOIN public.assets a ON a.asset_id = b.asset_id
        ORDER BY b.account_id`,
      p,
    );
    const settlements = await c.query<SettlementCheckRow>(
      `SELECT s.settlement_id, s.token_amount::text AS token_amount, s.usdc_amount::text AS usdc_amount,
              d.n::text AS delivery_n, d.amount::text AS delivery_amount, d.foreign_n::text AS delivery_foreign,
              y.n::text AS payment_n,  y.amount::text AS payment_amount,  y.foreign_n::text AS payment_foreign
         FROM public.settlements s
         CROSS JOIN LATERAL (
           SELECT (SELECT count(*) FROM public.journal_entries e
                    WHERE e.chain_id = s.chain_id AND e.settlement_id = s.settlement_id
                      AND e.entry_type = 'DVP_DELIVERY' AND e.block_number <= $2) AS n,
                  coalesce(sum(jp.amount) FILTER (WHERE jp.direction = 'DEBIT' AND ast.code = 'TTBILL'), 0) AS amount,
                  count(*) FILTER (WHERE ast.code <> 'TTBILL') AS foreign_n
             FROM public.journal_entries e
             JOIN public.journal_postings jp ON jp.entry_id = e.entry_id
             JOIN public.assets ast ON ast.asset_id = jp.asset_id
            WHERE e.chain_id = s.chain_id AND e.settlement_id = s.settlement_id
              AND e.entry_type = 'DVP_DELIVERY' AND e.block_number <= $2) d
         CROSS JOIN LATERAL (
           SELECT (SELECT count(*) FROM public.journal_entries e
                    WHERE e.chain_id = s.chain_id AND e.settlement_id = s.settlement_id
                      AND e.entry_type = 'DVP_PAYMENT' AND e.block_number <= $2) AS n,
                  coalesce(sum(jp.amount) FILTER (WHERE jp.direction = 'DEBIT' AND ast.code = 'USDC'), 0) AS amount,
                  count(*) FILTER (WHERE ast.code <> 'USDC') AS foreign_n
             FROM public.journal_entries e
             JOIN public.journal_postings jp ON jp.entry_id = e.entry_id
             JOIN public.assets ast ON ast.asset_id = jp.asset_id
            WHERE e.chain_id = s.chain_id AND e.settlement_id = s.settlement_id
              AND e.entry_type = 'DVP_PAYMENT' AND e.block_number <= $2) y
        WHERE s.chain_id = $1 AND s.status = 'SETTLED' AND s.block_number <= $2
        ORDER BY s.block_number, s.tx_index, s.log_index`,
      p,
    );
    // DvP entries at or before B whose settlement is missing, not SETTLED, or settled only after B.
    const orphans = await c.query<OrphanRow>(
      `SELECT e.settlement_id, e.entry_type::text AS entry_type, count(*)::text AS n
         FROM public.journal_entries e
         LEFT JOIN public.settlements s ON s.settlement_id = e.settlement_id AND s.chain_id = e.chain_id
        WHERE e.chain_id = $1 AND e.block_number <= $2 AND e.entry_type IN ('DVP_DELIVERY', 'DVP_PAYMENT')
          AND (s.settlement_id IS NULL OR s.status <> 'SETTLED' OR s.block_number > $2)
        GROUP BY e.settlement_id, e.entry_type
        ORDER BY e.settlement_id, e.entry_type`,
      p,
    );
    const trial = await c.query<{ code: string; net: string }>(
      `SELECT a.code, coalesce(sum(CASE jp.direction WHEN 'DEBIT' THEN jp.amount ELSE -jp.amount END), 0)::text AS net
         FROM public.assets a
         LEFT JOIN (public.journal_postings jp
                    JOIN public.journal_entries e ON e.entry_id = jp.entry_id AND e.chain_id = $1 AND e.block_number <= $2)
                ON jp.asset_id = a.asset_id
        WHERE a.chain_id = $1
        GROUP BY a.asset_id, a.code
        ORDER BY a.asset_id`,
      p,
    );
    // Every entry of the chain this transaction can see, whatever its block: the settlement_gate view
    // closes on any MANUAL entry newer than the mark the latest MATCH recorded.
    const hw = await c.query<{ hw: string }>(
      'SELECT coalesce(max(e.entry_id), 0)::text AS hw FROM public.journal_entries e WHERE e.chain_id = $1',
      [chain],
    );
    return {
      highWater: hw.rows[0]!.hw,
      accounts: bal.rows.map((r) => ({
        cls: r.class,
        asset: r.code,
        wallet: r.wallet === null ? null : getAddress(hexOf(r.wallet)),
        balance: BigInt(r.balance),
      })),
      settlements: settlements.rows,
      orphans: orphans.rows,
      trial: trial.rows,
    };
  });
}

// ---- chain side ---------------------------------------------------------------------------------

export interface ChainState {
  totalSupply: bigint;
  holders: Map<Address, { balance: bigint; frozen: bigint }>;
  settlementToken: bigint;
  settlementUsdc: bigint;
  settlementNative: bigint;
}

/** Exactly one 32-byte ABI word as a uint256. Anything else (e.g. 0x from an address with no code) fails. */
function word(data: Hex, what: string): bigint {
  if (!/^0x[0-9a-fA-F]{64}$/.test(data)) {
    throw new MulticallDecodeError(`${what} returned ${dec(BigInt(data.length - 2) / 2n)} bytes, expected 32`);
  }
  return hexToBigInt(data);
}

async function assertBlockHash(client: PublicClient, B: bigint, storedHash: Hex, when: string): Promise<void> {
  const block = await client.getBlock({ blockNumber: B });
  if (block.hash === null) throw new ReconRpcResponseError(`block ${dec(B)} has no hash`);
  if (block.hash.toLowerCase() !== storedHash.toLowerCase()) {
    throw Object.assign(new BlockHashMismatchError(`block ${dec(B)} ${when}: chain hash ${block.hash}, checkpoint hash ${storedHash}`), {
      onchain: block.hash,
    });
  }
}

async function readChain(client: PublicClient, cfg: Config, B: bigint, storedHash: Hex, holders: Address[]): Promise<ChainState> {
  await assertBlockHash(client, B, storedHash, 'before the reads');

  const calls: { target: Address; callData: Hex; what: string }[] = [
    { target: cfg.token, callData: encodeFunctionData({ abi: treasuryTokenAbi, functionName: 'totalSupply' }), what: 'token.totalSupply()' },
  ];
  for (const w of holders) {
    calls.push({ target: cfg.token, callData: encodeFunctionData({ abi: treasuryTokenAbi, functionName: 'balanceOf', args: [w] }), what: `token.balanceOf(${w})` });
    calls.push({
      target: cfg.token,
      callData: encodeFunctionData({ abi: treasuryTokenAbi, functionName: 'getFrozenTokens', args: [w] }),
      what: `token.getFrozenTokens(${w})`,
    });
  }
  calls.push({
    target: cfg.token,
    callData: encodeFunctionData({ abi: treasuryTokenAbi, functionName: 'balanceOf', args: [cfg.settlement] }),
    what: 'token.balanceOf(settlement)',
  });
  calls.push({
    target: cfg.usdc,
    callData: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [cfg.settlement] }),
    what: 'usdc.balanceOf(settlement)',
  });

  const values: bigint[] = [];
  for (let i = 0; i < calls.length; i += MULTICALL_CHUNK) {
    const chunk = calls.slice(i, i + MULTICALL_CHUNK);
    const res = await client.readContract({
      address: cfg.multicall3,
      abi: multicall3Abi,
      functionName: 'aggregate3',
      // allowFailure false: a reverting sub-call reverts the whole aggregate (an error, never a zero).
      args: [chunk.map((c) => ({ target: c.target, allowFailure: false, callData: c.callData }))],
      blockNumber: B,
    });
    if (res.length !== chunk.length) {
      throw new MulticallDecodeError(`aggregate3 returned ${dec(BigInt(res.length))} results for ${dec(BigInt(chunk.length))} calls`);
    }
    res.forEach((r, j) => {
      const c = chunk[j]!;
      if (!r.success) throw new MulticallDecodeError(`${c.what} failed`);
      values.push(word(r.returnData, c.what));
    });
  }
  const settlementNative = await client.getBalance({ address: cfg.settlement, blockNumber: B });
  // The reads were pinned to B by number: B must still be the same block after them.
  await assertBlockHash(client, B, storedHash, 'after the reads');

  const holderMap = new Map<Address, { balance: bigint; frozen: bigint }>();
  holders.forEach((w, k) => holderMap.set(w, { balance: values[1 + 2 * k]!, frozen: values[2 + 2 * k]! }));
  return {
    totalSupply: values[0]!,
    holders: holderMap,
    settlementToken: values[values.length - 2]!,
    settlementUsdc: values[values.length - 1]!,
    settlementNative,
  };
}

// ---- comparison ---------------------------------------------------------------------------------

type Checks = {
  totalSupply: { ok: boolean };
  holders: { ok: boolean; checked: number };
  settlementContract: { ok: boolean; warnings: string[] };
  settlements: { ok: boolean };
  trialBalance: { ok: boolean };
  noNegativeBalances: { ok: boolean };
  suspense: { ok: boolean };
  nonHolderToken: { ok: boolean };
};

const FAILED_CHECKS = (): Checks => ({
  totalSupply: { ok: false },
  holders: { ok: false, checked: 0 },
  settlementContract: { ok: false, warnings: [] },
  settlements: { ok: false },
  trialBalance: { ok: false },
  noNegativeBalances: { ok: false },
  suspense: { ok: false },
  nonHolderToken: { ok: false },
});

function holderSet(ledger: LedgerSnapshot): Address[] {
  const set = new Set<Address>();
  for (const a of ledger.accounts) if (HOLDER_CLASSES.includes(a.cls) && a.wallet !== null) set.add(a.wallet);
  return [...set].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1));
}

function sumOf(ledger: LedgerSnapshot, pred: (a: LedgerAccount) => boolean): bigint {
  return ledger.accounts.filter(pred).reduce((acc, a) => acc + a.balance, 0n);
}

/**
 * The eight checks over one ledger snapshot and one chain state, both at B. Pure. `holders` is the
 * ledger holder set (holderSet()); `onchain.holders` must hold an entry for each of them.
 */
export function compareAtBlock(ledger: LedgerSnapshot, onchain: ChainState, holders: Address[], cfg: Config, B: bigint) {
  const diffs: ReconDiff[] = [];
  const warnings: string[] = [];
  const add = (d: ReconDiff): void => {
    diffs.push(d);
  };
  const ran = (from: number): boolean => diffs.length === from;

  // 1. totalSupply vs ledger issuance.
  let mark = diffs.length;
  const ledgerSupply = sumOf(ledger, (a) => a.asset === 'TTBILL' && a.cls === 'ISSUANCE');
  if (onchain.totalSupply !== ledgerSupply) {
    add({ check: 'totalSupply', field: 'totalSupply', onchain: dec(onchain.totalSupply), ledger: dec(ledgerSupply) });
  }
  // Every token unit must sit with a wallet the ledger knows: a holder unknown to the ledger makes the
  // on-chain per-holder sum fall short of totalSupply, whatever the ledger books against it (e.g. SUSPENSE).
  let holderSum = 0n;
  for (const w of holders) holderSum += onchain.holders.get(w)!.balance;
  if (!holders.includes(cfg.settlement)) holderSum += onchain.settlementToken;
  if (holderSum !== onchain.totalSupply) {
    add({ check: 'totalSupply', field: 'holderSum', onchain: dec(onchain.totalSupply), ledger: dec(holderSum) });
  }
  const supplyOk = ran(mark);

  // 2. per holder: balanceOf vs AVAILABLE + FROZEN, getFrozenTokens vs FROZEN.
  mark = diffs.length;
  for (const w of holders) {
    const chainSide = onchain.holders.get(w)!;
    const avail = sumOf(ledger, (a) => a.asset === 'TTBILL' && a.cls === 'HOLDER_AVAILABLE' && a.wallet === w);
    const frozen = sumOf(ledger, (a) => a.asset === 'TTBILL' && a.cls === 'HOLDER_FROZEN' && a.wallet === w);
    if (chainSide.balance !== avail + frozen) {
      add({ check: 'holders', wallet: w, field: 'balance', onchain: dec(chainSide.balance), ledger: dec(avail + frozen) });
    }
    if (chainSide.frozen !== frozen) add({ check: 'holders', wallet: w, field: 'frozen', onchain: dec(chainSide.frozen), ledger: dec(frozen) });
  }
  // A holder account without a wallet cannot be compared with anything: never skip it silently.
  for (const a of ledger.accounts) {
    if (HOLDER_CLASSES.includes(a.cls) && a.wallet === null) {
      add({ check: 'holders', asset: a.asset, class: a.cls, field: 'nullWallet', onchain: null, ledger: dec(a.balance) });
    }
  }
  const holdersOk = ran(mark);

  // 3. settlement contract positions.
  mark = diffs.length;
  const s = cfg.settlement;
  const ledgerToken = sumOf(ledger, (a) => a.asset === 'TTBILL' && HOLDER_CLASSES.includes(a.cls) && a.wallet === s);
  if (onchain.settlementToken !== ledgerToken) {
    add({ check: 'settlementContract', wallet: s, field: 'tokenBalance', onchain: dec(onchain.settlementToken), ledger: dec(ledgerToken) });
  } else if (ledgerToken !== 0n) {
    warnings.push(`settlement contract ${s} holds ${dec(ledgerToken)} tTBILL base units at block ${dec(B)} (ledger agrees)`);
  }
  if (cfg.nativeTransferLog !== null) {
    const ledgerNative = sumOf(ledger, (a) => a.asset === 'USDC_NATIVE' && a.cls === 'SETTLEMENT_CONTRACT');
    if (onchain.settlementNative !== ledgerNative) {
      add({ check: 'settlementContract', wallet: s, field: 'nativeBalance', onchain: dec(onchain.settlementNative), ledger: dec(ledgerNative) });
    } else if (ledgerNative !== 0n) {
      warnings.push(`settlement contract ${s} native USDC balance is ${dec(ledgerNative)} (18 decimals) at block ${dec(B)} (ledger agrees): sweep pending`);
    }
  } else if (onchain.settlementNative !== 0n) {
    warnings.push(`settlement contract ${s} native balance is ${dec(onchain.settlementNative)} at block ${dec(B)} (no native ledger position on this chain)`);
  }
  if (onchain.settlementUsdc !== 0n) {
    warnings.push(`settlement contract ${s} USDC.balanceOf is ${dec(onchain.settlementUsdc)} (6 decimals) at block ${dec(B)}: sweep pending`);
  }
  const contractOk = ran(mark);

  // 4. every SETTLED settlement has exactly one delivery and one payment entry with its amounts; no orphans.
  mark = diffs.length;
  for (const r of ledger.settlements) {
    const settlementId = hexOf(r.settlement_id);
    const legs = [
      { n: r.delivery_n, amount: r.delivery_amount, foreign: r.delivery_foreign, expected: r.token_amount, entries: 'deliveryEntries', amt: 'deliveryAmount', asset: 'TTBILL' },
      { n: r.payment_n, amount: r.payment_amount, foreign: r.payment_foreign, expected: r.usdc_amount, entries: 'paymentEntries', amt: 'paymentAmount', asset: 'USDC' },
    ];
    for (const l of legs) {
      if (BigInt(l.n) !== 1n) {
        add({ check: 'settlements', settlementId, field: l.entries, onchain: '1', ledger: dec(BigInt(l.n)) });
        continue;
      }
      if (BigInt(l.foreign) !== 0n || l.expected === null || BigInt(l.amount) !== BigInt(l.expected)) {
        add({
          check: 'settlements',
          settlementId,
          asset: l.asset,
          field: l.amt,
          onchain: l.expected === null ? null : dec(BigInt(l.expected)),
          ledger: BigInt(l.foreign) !== 0n ? null : dec(BigInt(l.amount)),
        });
      }
    }
  }
  for (const o of ledger.orphans) {
    add({
      check: 'settlements',
      ...(o.settlement_id === null ? {} : { settlementId: hexOf(o.settlement_id) }),
      field: o.entry_type === 'DVP_DELIVERY' ? 'deliveryEntries' : 'paymentEntries',
      onchain: '0',
      ledger: dec(BigInt(o.n)),
    });
  }
  const settlementsOk = ran(mark);

  // 5. trial balance per asset.
  mark = diffs.length;
  for (const r of ledger.trial) {
    if (BigInt(r.net) !== 0n) add({ check: 'trialBalance', asset: r.code, field: 'debitsMinusCredits', onchain: null, ledger: dec(BigInt(r.net)) });
  }
  const trialOk = ran(mark);

  // 6. no negative balance in holder or settlement-contract accounts.
  mark = diffs.length;
  for (const a of ledger.accounts) {
    if (NON_NEGATIVE_CLASSES.includes(a.cls) && a.balance < 0n) {
      add({ check: 'noNegativeBalances', ...(a.wallet === null ? {} : { wallet: a.wallet }), asset: a.asset, class: a.cls, field: 'balance', onchain: null, ledger: dec(a.balance) });
    }
  }
  const negOk = ran(mark);

  // 7. nothing parked in SUSPENSE: a break is not resolved while value sits there.
  mark = diffs.length;
  for (const a of ledger.accounts) {
    if (a.cls === 'SUSPENSE' && a.balance !== 0n) {
      add({ check: 'suspense', ...(a.wallet === null ? {} : { wallet: a.wallet }), asset: a.asset, field: 'balance', onchain: null, ledger: dec(a.balance) });
    }
  }
  const suspenseOk = ran(mark);

  // 8. tTBILL only lives in holder classes, ISSUANCE and SUSPENSE: any other class holding it is a break.
  mark = diffs.length;
  for (const a of ledger.accounts) {
    if (a.asset === 'TTBILL' && NON_HOLDER_CLASSES.includes(a.cls) && a.balance !== 0n) {
      add({ check: 'nonHolderToken', field: 'balance', class: a.cls, ...(a.wallet === null ? {} : { wallet: a.wallet }), onchain: null, ledger: dec(a.balance) });
    }
  }
  const nonHolderOk = ran(mark);

  const checks: Checks = {
    totalSupply: { ok: supplyOk },
    holders: { ok: holdersOk, checked: holders.length },
    settlementContract: { ok: contractOk, warnings },
    settlements: { ok: settlementsOk },
    trialBalance: { ok: trialOk },
    noNegativeBalances: { ok: negOk },
    suspense: { ok: suspenseOk },
    nonHolderToken: { ok: nonHolderOk },
  };
  return { diffs, warnings, checks, ledgerSupply };
}

// ---- orchestration ------------------------------------------------------------------------------

interface Outcome {
  status: 'MATCH' | 'BREAK' | 'ERROR';
  endpoint: string;
  /**
   * The eight checks, plus ledgerHighWater on MATCH and BREAK (the ledger high-water mark of the compared
   * snapshot); for an ERROR recorded outside the reconciler, just {[check]: {ok: false}}.
   */
  checks: (Checks & { ledgerHighWater?: string }) | Record<string, { ok: boolean }>;
  diffPayload: Record<string, unknown>;
  onchainSupply: bigint | null;
  ledgerSupply: bigint | null;
  holdersChecked: number;
  warnings: string[];
}

/** An ERROR outcome anchored at B: the shape every ERROR snapshot has (reconciler or recordErrorSnapshot). */
function errorOutcome(
  B: bigint,
  blockHash: Hex,
  endpoint: string,
  error: { kind: string; message: string; attempts?: unknown },
  extra: Record<string, unknown>,
  checks: Outcome['checks'],
): Outcome {
  return {
    status: 'ERROR',
    endpoint,
    checks,
    diffPayload: { block: dec(B), blockHash, ...extra, error },
    onchainSupply: null,
    ledgerSupply: null,
    holdersChecked: 0,
    warnings: [],
  };
}

async function buildClients(cfg: Config, notes: string[], attempts: { endpoint: string; kind: string }[]): Promise<ReconEndpoint[]> {
  const out: ReconEndpoint[] = [];
  for (const url of cfg.rpcUrls) {
    const endpoint = redactRpcUrl(url);
    try {
      out.push({ client: await createVerifiedClient(url, cfg.chainId), endpoint });
    } catch (e) {
      const d = describe(e, endpoint);
      attempts.push({ endpoint, kind: d.kind });
      notes.push(`RPC endpoint ${endpoint} skipped: ${d.kind}`);
    }
  }
  return out;
}

/** Injected clients get the same eth_chainId assertion as built ones; a failing one is skipped and noted. */
async function verifyClients(
  clients: ReconEndpoint[],
  cfg: Config,
  notes: string[],
  attempts: { endpoint: string; kind: string }[],
): Promise<ReconEndpoint[]> {
  const out: ReconEndpoint[] = [];
  for (const ep of clients) {
    try {
      const actual = bigintToSafeNumber(BigInt(await ep.client.getChainId()));
      if (actual !== cfg.chainId) throw new ChainIdMismatchError(cfg.chainId, actual);
      out.push(ep);
    } catch (e) {
      const d = describe(e, ep.endpoint);
      attempts.push({ endpoint: ep.endpoint, kind: d.kind });
      notes.push(`RPC endpoint ${ep.endpoint} skipped: ${d.kind}`);
    }
  }
  return out;
}

async function evaluate(s: Db, deps: ReconDeps, B: bigint, storedHash: Hex): Promise<Outcome> {
  const { cfg } = deps;
  const notes: string[] = [];
  const attempts: { endpoint: string; kind: string }[] = [];
  const error = (endpoint: string, err: { kind: string; message: string }, extra: Record<string, unknown> = {}): Outcome => ({
    ...errorOutcome(B, storedHash, endpoint, attempts.length > 0 ? { ...err, attempts } : err, extra, FAILED_CHECKS()),
    warnings: notes,
  });

  let ledger: LedgerSnapshot;
  try {
    ledger = await readLedger(s, BigInt(cfg.chainId).toString(10), B);
  } catch (e) {
    return error('<none>', describe(e, 'ledger read'));
  }
  const holders = holderSet(ledger);

  const endpoints =
    deps.clients === undefined ? await buildClients(cfg, notes, attempts) : await verifyClients(deps.clients, cfg, notes, attempts);
  if (endpoints.length === 0) {
    const tried = attempts.map((a) => a.endpoint);
    return error(tried.at(-1) ?? '<none>', {
      kind: 'NoRpcEndpoint',
      message: `no RPC endpoint passed chain-id verification (tried: ${tried.length === 0 ? 'none' : tried.join(', ')})`,
    });
  }

  let last: { endpoint: string; err: { kind: string; message: string } } | null = null;
  for (const ep of endpoints) {
    let onchain: ChainState;
    try {
      onchain = await readChain(ep.client, cfg, B, storedHash, holders);
    } catch (e) {
      if (e instanceof BlockHashMismatchError) {
        const chainHash = (e as BlockHashMismatchError & { onchain: Hex }).onchain;
        return error(ep.endpoint, describe(e, ep.endpoint), {
          diffs: [{ check: 'blockHash', field: 'blockHash', onchain: chainHash, ledger: storedHash }],
        });
      }
      last = { endpoint: ep.endpoint, err: describe(e, ep.endpoint) };
      attempts.push({ endpoint: ep.endpoint, kind: last.err.kind });
      notes.push(`RPC endpoint ${ep.endpoint} failed: ${last.err.kind}`);
      continue;
    }
    try {
      const r = compareAtBlock(ledger, onchain, holders, cfg, B);
      return {
        status: r.diffs.length === 0 ? 'MATCH' : 'BREAK',
        endpoint: ep.endpoint,
        checks: { ...r.checks, ledgerHighWater: ledger.highWater },
        diffPayload: { block: dec(B), blockHash: storedHash, diffs: r.diffs },
        onchainSupply: onchain.totalSupply,
        ledgerSupply: r.ledgerSupply,
        holdersChecked: holders.length,
        warnings: [...notes, ...r.warnings],
      };
    } catch (e) {
      return error(ep.endpoint, describe(e, 'comparison'));
    }
  }
  return error(last!.endpoint, last!.err);
}

/** The one INSERT of a recon_snapshots row, shared by the reconciler and recordErrorSnapshot. */
async function insertSnapshot(
  s: Db,
  chain: string,
  runId: string,
  B: bigint,
  blockHash: Buffer,
  o: Omit<Outcome, 'warnings'>,
): Promise<bigint> {
  const ins = await s.query<{ snapshot_id: string }>(
    `INSERT INTO recon_snapshots (chain_id, block_number, block_hash, status, onchain_total_supply, ledger_total_supply,
                                  holders_checked, checks, diff_payload, rpc_endpoint, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING snapshot_id`,
    [
      chain, dec(B), blockHash, o.status,
      o.onchainSupply === null ? null : dec(o.onchainSupply), o.ledgerSupply === null ? null : dec(o.ledgerSupply),
      o.holdersChecked, JSON.stringify(o.checks), JSON.stringify(o.diffPayload), o.endpoint, runId,
    ],
  );
  return BigInt(ins.rows[0]!.snapshot_id);
}

/** The latest checkpoint of the chain (the block every snapshot is anchored to), or undefined. */
async function latestCheckpoint(s: Db, chain: string): Promise<{ to_block: string; to_block_hash: Buffer } | undefined> {
  const cp = await s.query<{ to_block: string; to_block_hash: Buffer }>(
    'SELECT to_block, to_block_hash FROM indexer_checkpoints WHERE chain_id = $1 ORDER BY to_block DESC LIMIT 1',
    [chain],
  );
  return cp.rows[0];
}

/**
 * Records an ERROR snapshot for a failure OUTSIDE the reconciler (a failed sync: classifier or decoder fault,
 * reorg, RPC outage), so the settlement gate closes at once instead of staying OPEN on the previous MATCH
 * until it goes stale. Taken under the same per-chain run lock as everything else (the failed sync has
 * released it by the time its error reaches the caller). Anchored at the latest checkpoint block:
 * diff_payload {block, blockHash, check, error: {kind, message}}, checks {[check]: {ok: false}}.
 * `error` and `endpoint` MUST already be sanitised / redacted by the caller ('<none>' when no endpoint was
 * reached). ERROR needs no resolution: the next MATCH reopens the gate. Skipped (nothing written) when
 * there is no checkpoint yet (nothing to anchor a snapshot to) or the lock is held.
 */
export async function recordErrorSnapshot(
  deps: { db: Db; cfg: Config; runId: string },
  args: { check: string; error: { kind: string; message: string }; endpoint: string },
): Promise<ReconResult | ReconSkipped> {
  const chain = BigInt(deps.cfg.chainId).toString(10);
  const out = await withChainLock(deps.db, deps.cfg.chainId, async (s): Promise<ReconResult | ReconSkipped> => {
    const row = await latestCheckpoint(s, chain);
    if (row === undefined) return { skipped: 'NO_CHECKPOINT' };
    const B = BigInt(row.to_block);
    const o = errorOutcome(B, hexOf(row.to_block_hash), args.endpoint, args.error, { check: args.check }, { [args.check]: { ok: false } });
    const snapshotId = await insertSnapshot(s, chain, deps.runId, B, row.to_block_hash, o);
    return { snapshotId, status: 'ERROR', block: B, warnings: [] };
  });
  return out.locked ? out.result : { skipped: 'LOCKED' };
}

/**
 * Point-in-time reconciliation (ADR-006) at B = the latest checkpoint's to_block, under the per-chain run
 * lock. Writes exactly one recon_snapshots row: MATCH only when every check ran and found no difference;
 * BREAK with diffs; ERROR on a block-hash mismatch, when no endpoint can serve B, or on any other failure
 * (sanitised: no raw error text). Returns the result rather than throwing; throws only if the snapshot
 * insert (or the checkpoint read that precedes any snapshot) fails.
 */
export async function runReconcile(deps: ReconDeps): Promise<ReconResult | ReconSkipped> {
  const { cfg, runId } = deps;
  const chain = BigInt(cfg.chainId).toString(10);
  const out = await withChainLock(deps.db, cfg.chainId, async (s): Promise<ReconResult | ReconSkipped> => {
    const row = await latestCheckpoint(s, chain);
    if (row === undefined) return { skipped: 'NO_CHECKPOINT' };
    const B = BigInt(row.to_block);
    const o = await evaluate(s, deps, B, hexOf(row.to_block_hash));
    const snapshotId = await insertSnapshot(s, chain, runId, B, row.to_block_hash, o);
    return { snapshotId, status: o.status, block: B, warnings: o.warnings };
  });
  return out.locked ? out.result : { skipped: 'LOCKED' };
}
