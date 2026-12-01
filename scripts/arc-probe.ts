/**
 * Arc Testnet probe. Run from the repo root:
 *
 *   pnpm probe           read-only: no key, sends nothing. Writes packages/runner/test/fixtures/arc-testnet-*.json
 *   pnpm probe -- --sign  sends exactly ONE native transfer of 1 wei (10^-18 USDC); see signingProbe() below.
 *
 * Read-only part: asserts chain id 5042002; reads decimals, base fee and code at the predeploys; scans the last
 * 2,000 blocks for logs of the USDC ERC-20 interface (0x3600...) and of the native-transfer emitter (0xff...fe);
 * checks the pairing rule on every USDC Transfer log; saves one native-only and one ERC-20 receipt as fixtures;
 * compares eth_getBalance with balanceOf at one block (the rounding question); checks that gas fees emit no log;
 * and tries an eth_call at block 1000. Nothing is fabricated: if no suitable transaction is found it exits non-zero.
 *
 * All amounts are bigint (JSON output: decimal strings). The signing part reads the key ONLY from the environment
 * variable PROBE_PRIVATE_KEY (never a file, never an argument).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVerifiedClient } from '@arc-dvp/core';
import {
  createWalletClient,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  isAddress,
  isHex,
  parseAbiItem,
  toEventSelector,
  BaseError,
  HttpRequestError,
  TimeoutError,
  type Address,
  type Hash,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const CHAIN_ID = 5042002;
const RPC_URL = process.env['PROBE_RPC_URL'] ?? 'https://rpc.testnet.arc.io';
const USDC = getAddress('0x3600000000000000000000000000000000000000');
const NATIVE_EMITTER = getAddress('0xfffffffffffffffffffffffffffffffffffffffe');
const MULTICALL3 = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
const PERMIT2 = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3');
const E12 = 10n ** 12n;
const ZERO_ADDRESS = getAddress('0x0000000000000000000000000000000000000000');
const SCAN_BLOCKS = 2000n;
const MAX_ROUNDING_ADDRESSES = 60;
const FIXTURES = new URL('../packages/runner/test/fixtures/', import.meta.url);

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

type TransferLog = Log<bigint, number, false, typeof TRANSFER>;
interface Row {
  address: Address;
  blockNumber: bigint;
  txHash: Hash;
  logIndex: number;
  from: Address;
  to: Address;
  value: bigint;
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString(10) : x), 2);
const out = (line = ''): void => {
  process.stdout.write(`${line}\n`);
};
function fail(msg: string): never {
  throw new Error(`arc-probe: ${msg}`);
}

function toRow(l: TransferLog): Row {
  if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) return fail('pending log returned');
  return {
    address: getAddress(l.address),
    blockNumber: l.blockNumber,
    txHash: l.transactionHash,
    logIndex: l.logIndex,
    from: getAddress(l.args.from ?? fail('log without from')),
    to: getAddress(l.args.to ?? fail('log without to')),
    value: l.args.value ?? fail('log without value'),
  };
}

interface RangeRequest {
  fromBlock: string;
  toBlock: string;
  size: string;
  ok: boolean;
  error: string | null;
}
interface LogScan {
  rows: Row[];
  requests: RangeRequest[];
}

/** getLogs over [from, to], halving the chunk size whenever the node refuses a range; every request is recorded. */
async function transferLogs(client: PublicClient, address: Address, from: bigint, to: bigint): Promise<LogScan> {
  const rows: Row[] = [];
  const requests: RangeRequest[] = [];
  let size = to - from + 1n;
  let start = from;
  while (start <= to) {
    const end = start + size - 1n > to ? to : start + size - 1n;
    const req: RangeRequest = { fromBlock: start.toString(), toBlock: end.toString(), size: (end - start + 1n).toString(), ok: true, error: null };
    requests.push(req);
    try {
      const logs = await client.getLogs({ address, event: TRANSFER, fromBlock: start, toBlock: end });
      for (const l of logs) rows.push(toRow(l));
      start = end + 1n;
    } catch (e) {
      req.ok = false;
      req.error = e instanceof Error ? `${e.name}: ${e.message.split('\n')[0]}` : 'unknown error';
      if (size <= 50n) throw e;
      size /= 2n;
    }
  }
  return { rows, requests };
}

function summarizeScan(requests: RangeRequest[]): { largestAccepted: string; requests: string; failures: string } {
  const accepted = requests.filter((r) => r.ok).map((r) => BigInt(r.size));
  const largest = accepted.reduce((m, x) => (x > m ? x : m), 0n);
  return { largestAccepted: largest.toString(), requests: String(requests.length), failures: String(requests.filter((r) => !r.ok).length) };
}

type Outcome = { outcome: 'served' | 'node-answered-error' | 'transport-failure'; detail: string; retried: boolean };

/** Runs one historical query. A failure is retried once; an HTTP/timeout failure is a transport failure, anything the node answered is its answer. */
async function historical(fn: () => Promise<string>): Promise<Outcome> {
  let retried = false;
  for (;;) {
    try {
      return { outcome: 'served', detail: await fn(), retried };
    } catch (e) {
      if (!retried) {
        retried = true;
        continue;
      }
      const transport = e instanceof BaseError ? e.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError) !== null : !(e instanceof Error);
      const msg = e instanceof Error ? e.message.split('\n')[0]! : 'unknown';
      return { outcome: transport ? 'transport-failure' : 'node-answered-error', detail: `${e instanceof Error ? e.name : 'error'}: ${msg}`, retried };
    }
  }
}

function cast(args: string[]): string {
  return execFileSync('cast', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

interface Split {
  native: bigint;
  erc20: bigint;
  nativeDiv1e12: bigint;
  nativeMod1e12: bigint;
  erc20EqualsFloor: boolean;
}

async function readonlyProbe(): Promise<void> {
  const client = await createVerifiedClient(RPC_URL, CHAIN_ID);
  const head = await client.getBlockNumber();
  const from = head - SCAN_BLOCKS + 1n;
  out(`Arc Testnet read-only probe, rpc ${RPC_URL}`);
  out(`chain id ${CHAIN_ID} (asserted), head block ${head}, scan range ${from}..${head}`);
  out();

  // 1. basics
  const decimals = await client.readContract({ address: USDC, abi: erc20Abi, functionName: 'decimals' });
  const headBlock = await client.getBlock({ blockNumber: head });
  const baseFee = headBlock.baseFeePerGas ?? fail('no baseFeePerGas on the head block');
  const codeOf = async (a: Address): Promise<number> => ((await client.getCode({ address: a })) ?? '0x').length;
  const code = {
    usdc: await codeOf(USDC),
    multicall3: await codeOf(MULTICALL3),
    permit2: await codeOf(PERMIT2),
    nativeEmitter: await codeOf(NATIVE_EMITTER),
  };
  out('== predeploys');
  out(`USDC ${USDC} decimals() = ${decimals}`);
  out(`base fee at block ${head}: ${baseFee} wei (${baseFee / 10n ** 9n} gwei)`);
  out(`code length (hex chars incl. 0x): USDC ${code.usdc}, Multicall3 ${code.multicall3}, Permit2 ${code.permit2}, ${NATIVE_EMITTER} ${code.nativeEmitter}`);
  out();

  // 2. logs
  const usdcScan = await transferLogs(client, USDC, from, head);
  const nativeScan = await transferLogs(client, NATIVE_EMITTER, from, head);
  const usdcLogs = usdcScan.rows;
  const nativeLogs = nativeScan.rows;
  const scanSummary = { usdc: summarizeScan(usdcScan.requests), nativeEmitter: summarizeScan(nativeScan.requests) };
  out('== logs in the scan range');
  out(`getLogs requests: USDC ${scanSummary.usdc.requests} (${scanSummary.usdc.failures} failed, largest accepted range ${scanSummary.usdc.largestAccepted} blocks); emitter ${scanSummary.nativeEmitter.requests} (${scanSummary.nativeEmitter.failures} failed, largest accepted range ${scanSummary.nativeEmitter.largestAccepted} blocks)`);
  for (const [name, sc] of [['USDC', usdcScan], ['emitter', nativeScan]] as const)
    for (const r of sc.requests.filter((x) => !x.ok)) out(`  ${name} refused ${r.fromBlock}..${r.toBlock} (${r.size} blocks): ${r.error}`);
  out(`${USDC} Transfer logs: ${usdcLogs.length}`);
  out(`${NATIVE_EMITTER} Transfer logs: ${nativeLogs.length}`);
  if (usdcLogs.length === 0) fail('no USDC ERC-20 Transfer log in the last 2,000 blocks; nothing to save');
  const emitsNative = nativeLogs.length > 0;

  // pairing rule over every USDC Transfer log of the range: the log right before it (same tx) is the emitter's
  // log with the same from/to and value = erc20 value x 10^12
  const nativeAt = new Map(nativeLogs.map((r) => [`${r.txHash}:${r.logIndex}`, r]));
  const matches = (n: Row | undefined, u: Row): boolean => n !== undefined && n.from === u.from && n.to === u.to && n.value === u.value * E12;
  let paired = 0;
  const unpaired: { txHash: Hash; blockNumber: bigint; logIndex: number; reason: string; selector: string }[] = [];
  let pairedTwoBefore = 0;
  let zeroValueNoNative = 0;
  type Shape = 'adjacent' | 'twoBefore' | 'zeroValueNoNative';
  const shapeRows: Record<Shape, Row[]> = { adjacent: [], twoBefore: [], zeroValueNoNative: [] };
  for (const u of usdcLogs) {
    if (matches(nativeAt.get(`${u.txHash}:${u.logIndex - 1}`), u)) {
      paired += 1;
      shapeRows.adjacent.push(u);
      continue;
    }
    // a native log two logs earlier with one other log in between (observed on burns)
    if (matches(nativeAt.get(`${u.txHash}:${u.logIndex - 2}`), u)) {
      pairedTwoBefore += 1;
      shapeRows.twoBefore.push(u);
      continue;
    }
    if (u.value === 0n && nativeAt.get(`${u.txHash}:${u.logIndex - 1}`) === undefined) {
      zeroValueNoNative += 1; // a zero-value ERC-20 transfer moves nothing, so there is no native log to pair
      shapeRows.zeroValueNoNative.push(u);
      continue;
    }
    const n = nativeAt.get(`${u.txHash}:${u.logIndex - 1}`);
    const reason =
      n === undefined
        ? 'no 0xff..fe log at logIndex-1 or logIndex-2'
        : n.from !== u.from || n.to !== u.to
          ? 'from/to differ'
          : `value mismatch (native ${n.value}, erc20 ${u.value})`;
    unpaired.push({ txHash: u.txHash, blockNumber: u.blockNumber, logIndex: u.logIndex, reason, selector: '' });
  }
  // one recorded sample per shape: the transaction's logs with emitter, topic0 and decoded Transfer fields
  const KNOWN_TOPICS: Record<string, string> = {
    [toEventSelector('Transfer(address,address,uint256)')]: 'Transfer(address,address,uint256)',
    [toEventSelector('Burn(address,uint256)')]: 'Burn(address,uint256) (topic0 hash match only; parameter names and indexing not checked)',
  };
  const decodeLogFields = (l: { topics: readonly Hex[]; data: Hex }): { from: string; to: string; value: string } | null =>
    l.topics[0] === toEventSelector('Transfer(address,address,uint256)') && l.topics.length === 3 && l.data.length === 66
      ? { from: getAddress(`0x${l.topics[1]!.slice(26)}`), to: getAddress(`0x${l.topics[2]!.slice(26)}`), value: BigInt(l.data).toString() }
      : null;
  const sampleShape = async (shape: Shape): Promise<unknown> => {
    const u = shapeRows[shape][0];
    if (u === undefined) return null;
    const rc = await client.getTransactionReceipt({ hash: u.txHash });
    const logs = rc.logs.map((l) => ({
      logIndex: String(l.logIndex),
      emitter: getAddress(l.address),
      topic0: l.topics[0] ?? null,
      knownSignature: l.topics[0] === undefined ? null : (KNOWN_TOPICS[l.topics[0]] ?? null),
      transfer: decodeLogFields(l),
    }));
    const interveningLogs = shape === 'twoBefore' ? logs.filter((l) => Number(l.logIndex) === u.logIndex - 1) : [];
    return { txHash: u.txHash, blockNumber: u.blockNumber.toString(), usdcTransferLogIndex: String(u.logIndex), interveningLogs, logs };
  };
  const toZero = (shape: Shape): string => String(shapeRows[shape].filter((r) => r.to === ZERO_ADDRESS).length);
  const shapeSamples = { adjacent: await sampleShape('adjacent'), twoBefore: await sampleShape('twoBefore'), zeroValueNoNative: await sampleShape('zeroValueNoNative') };
  const toZeroCounts = { adjacent: toZero('adjacent'), twoBefore: toZero('twoBefore'), zeroValueNoNative: toZero('zeroValueNoNative') };
  for (const x of unpaired.slice(0, 5)) x.selector = (await client.getTransaction({ hash: x.txHash })).input.slice(0, 10);
  out(`USDC Transfer logs paired with the immediately preceding (logIndex-1) 0xff..fe log of value x 10^12: ${paired} of ${usdcLogs.length}`);
  out(`USDC Transfer logs paired with the 0xff..fe log at logIndex-2 (one other log in between): ${pairedTwoBefore}`);
  out(`zero-value USDC Transfer logs with no 0xff..fe log (nothing moved): ${zeroValueNoNative}`);
  out(`USDC Transfer logs whose recipient is the zero address, per shape: adjacent ${toZeroCounts.adjacent}, logIndex-2 ${toZeroCounts.twoBefore}, zero-value ${toZeroCounts.zeroValueNoNative}`);
  for (const [shape, sample] of Object.entries(shapeSamples)) {
    out(`sample (${shape}): ${sample === null ? 'none in range' : ''}`);
    if (sample !== null) {
      const sm = sample as { txHash: string; blockNumber: string; usdcTransferLogIndex: string; logs: { logIndex: string; emitter: string; topic0: string | null; knownSignature: string | null; transfer: { from: string; to: string; value: string } | null }[] };
      out(`  tx ${sm.txHash} block ${sm.blockNumber}, USDC Transfer at logIndex ${sm.usdcTransferLogIndex}`);
      for (const l of sm.logs) out(`    logIndex ${l.logIndex} emitter ${l.emitter} topic0 ${l.topic0}${l.knownSignature === null ? '' : ` = ${l.knownSignature}`}${l.transfer === null ? '' : ` from ${l.transfer.from} to ${l.transfer.to} value ${l.transfer.value}`}`);
    }
  }
  out(`USDC Transfer logs with no matching 0xff..fe log at logIndex-1 or logIndex-2: ${unpaired.length}`);
  for (const x of unpaired.slice(0, 5)) out(`  unpaired: tx ${x.txHash} block ${x.blockNumber} logIndex ${x.logIndex} selector ${x.selector}: ${x.reason}`);
  out();

  // 3. choose the ERC-20 example: a tx whose every USDC Transfer log is paired
  const unpairedTx = new Set(usdcLogs.filter((u) => !matches(nativeAt.get(`${u.txHash}:${u.logIndex - 1}`), u)).map((x) => x.txHash));
  const erc20Pick = usdcLogs.find((u) => !unpairedTx.has(u.txHash));
  if (emitsNative && erc20Pick === undefined) fail('no ERC-20 USDC transaction with fully paired logs found');
  const erc20Tx = (erc20Pick ?? usdcLogs[0]!).txHash;

  // 4. choose a native-only example: a tx with an 0xff..fe log, no 0x3600 log, no calldata, value > 0, one log only
  const usdcTxs = new Set(usdcLogs.map((r) => r.txHash));
  const candidates: { row: Row; value: bigint; from: Address; gasUsed: bigint; effectiveGasPrice: bigint; logCount: number }[] = [];
  for (const r of nativeLogs) {
    if (usdcTxs.has(r.txHash) || candidates.length >= 30) continue;
    if (candidates.some((c) => c.row.txHash === r.txHash)) continue;
    const tx = await client.getTransaction({ hash: r.txHash });
    if (tx.input !== '0x' || tx.value === 0n) continue;
    const rc = await client.getTransactionReceipt({ hash: r.txHash });
    if (rc.status !== 'success') continue;
    candidates.push({ row: r, value: tx.value, from: getAddress(tx.from), gasUsed: rc.gasUsed, effectiveGasPrice: rc.effectiveGasPrice, logCount: rc.logs.length });
  }
  out('== native-only transfers (no calldata, value > 0, no 0x3600 log)');
  out(`candidates examined: ${candidates.length}`);
  const nativePick = candidates.find((c) => c.logCount === 1) ?? candidates[0];
  if (nativePick === undefined) {
    out(emitsNative ? 'no native-only transfer found among the 0xff..fe logs' : 'no 0xff..fe logs at all in the range, so no native-only transfer could be identified from logs');
    fail('no native-only transfer found in the last 2,000 blocks; nothing to save');
  }
  const nativeTx = nativePick.row.txHash;
  const nativeReceipt = await client.getTransactionReceipt({ hash: nativeTx });
  out(`chosen: tx ${nativeTx}, block ${nativePick.row.blockNumber}, ${nativePick.from} -> ${nativePick.row.to}, value ${nativePick.value} wei`);
  out(`its receipt has ${nativeReceipt.logs.length} log(s):`);
  for (const l of nativeReceipt.logs) {
    out(`  logIndex ${l.logIndex} address ${l.address} topic0 ${l.topics[0]} data ${l.data}`);
  }
  out();

  // 5. save fixtures with `cast receipt --json` so the shape is identical to the mainnet fixtures
  mkdirSync(fileURLToPath(FIXTURES), { recursive: true });
  const save = (tx: Hash, file: string): void => {
    writeFileSync(new URL(file, FIXTURES), cast(['receipt', tx, '--json', '--rpc-url', RPC_URL]).trim() + '\n');
  };
  save(nativeTx, 'arc-testnet-native-transfer.json');
  save(erc20Tx, 'arc-testnet-erc20-paired.json');
  const erc20Receipt = await client.getTransactionReceipt({ hash: erc20Tx });
  out('== ERC-20 USDC transfer receipt');
  out(`chosen: tx ${erc20Tx}, block ${erc20Receipt.blockNumber}, ${erc20Receipt.logs.length} log(s)`);
  for (const l of erc20Receipt.logs) out(`  logIndex ${l.logIndex} address ${l.address} data ${l.data}`);
  out('saved packages/runner/test/fixtures/arc-testnet-native-transfer.json and arc-testnet-erc20-paired.json');
  out();

  // 6. rounding: eth_getBalance vs balanceOf at the SAME block
  const addrs: Address[] = [];
  const addAddr = (a: Address): void => {
    if (!addrs.includes(a) && addrs.length < MAX_ROUNDING_ADDRESSES) addrs.push(a);
  };
  addAddr(nativePick.from);
  addAddr(getAddress(nativePick.row.to));
  for (const l of erc20Receipt.logs) for (const t of l.topics.slice(1)) addAddr(getAddress(`0x${t.slice(26)}`));
  for (const r of [...nativeLogs].reverse()) {
    addAddr(r.from);
    addAddr(r.to);
  }
  const balanceBlock = head;
  const splits: { address: Address; split: Split; source: string }[] = [];
  for (let i = 0; i < addrs.length; i += 10) {
    const batch = addrs.slice(i, i + 10);
    const res = await Promise.all(
      batch.map(async (a) => {
        const native = await client.getBalance({ address: a, blockNumber: balanceBlock });
        const erc20 = await client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a], blockNumber: balanceBlock });
        return { a, native, erc20 };
      }),
    );
    for (const { a, native, erc20 } of res) {
      splits.push({
        address: a,
        source: i === 0 ? 'receipts' : 'recent senders/recipients',
        split: { native, erc20, nativeDiv1e12: native / E12, nativeMod1e12: native % E12, erc20EqualsFloor: erc20 === native / E12 },
      });
    }
    if (splits.filter((s) => s.split.nativeMod1e12 !== 0n).length >= 5) break;
  }
  const withRemainder = splits.filter((s) => s.split.nativeMod1e12 !== 0n);
  out(`== rounding: eth_getBalance vs balanceOf at block ${balanceBlock}`);
  out(`addresses read: ${splits.length}; with a non-zero remainder (native % 10^12): ${withRemainder.length}`);
  for (const s of withRemainder.slice(0, 8).concat(splits.filter((x) => x.split.nativeMod1e12 === 0n).slice(0, 2))) {
    out(`  ${s.address}`);
    out(`    native ${s.split.native}  erc20 ${s.split.erc20}  native/10^12 ${s.split.nativeDiv1e12}  native%10^12 ${s.split.nativeMod1e12}  erc20 == floor(native/10^12): ${s.split.erc20EqualsFloor}`);
  }
  const rounding =
    withRemainder.length === 0 ? 'untested' : withRemainder.every((s) => s.split.erc20EqualsFloor) ? 'floor' : 'not-floor';
  out(`rounding verdict: ${rounding}${rounding === 'untested' ? ' (no address with a non-zero remainder found)' : ''}`);
  out();

  // 7. gas fees emit no log: balance(block-1) - balance(block) == value + gasUsed x effectiveGasPrice for a sender
  // that has no other involvement in the block
  out('== gas fee check (sender balance at block-1 vs block)');
  type GasCheck = { txHash: Hash; blockNumber: bigint; sender: Address; before: bigint; after: bigint; value: bigint; gasUsed: bigint; effectiveGasPrice: bigint; fee: bigint; equal: boolean; receiptLogs: number; logWithFeeValue: boolean };
  let gas: GasCheck | null = null;
  for (const c of candidates) {
    const bn = c.row.blockNumber;
    const blk = await client.getBlock({ blockNumber: bn, includeTransactions: true });
    const sameSenderTxs = blk.transactions.filter((t) => getAddress(t.from) === c.from).length;
    const involved = nativeLogs.filter((r) => r.blockNumber === bn && (r.from === c.from || r.to === c.from)).length;
    if (sameSenderTxs !== 1 || involved !== 1) continue; // other activity of the sender in that block would blur the arithmetic
    if (blk.miner !== undefined && getAddress(blk.miner) === c.from) continue; // the block's fee recipient is credited, not debited
    const before = await client.getBalance({ address: c.from, blockNumber: bn - 1n });
    const after = await client.getBalance({ address: c.from, blockNumber: bn });
    const rc = await client.getTransactionReceipt({ hash: c.row.txHash });
    const fee = c.gasUsed * c.effectiveGasPrice;
    const logWithFeeValue = rc.logs.some((l) => isHex(l.data) && BigInt(l.data) === fee);
    gas = { txHash: c.row.txHash, blockNumber: bn, sender: c.from, before, after, value: c.value, gasUsed: c.gasUsed, effectiveGasPrice: c.effectiveGasPrice, fee, equal: before - after === c.value + fee, receiptLogs: rc.logs.length, logWithFeeValue };
    break;
  }
  if (gas === null) out('no candidate with a sender that is otherwise idle in its block; not checked');
  else {
    out(`tx ${gas.txHash} block ${gas.blockNumber} sender ${gas.sender}`);
    out(`balance before (block-1) ${gas.before}, after (block) ${gas.after}, difference ${gas.before - gas.after}`);
    out(`value ${gas.value} + gasUsed ${gas.gasUsed} x effectiveGasPrice ${gas.effectiveGasPrice} = ${gas.value + gas.fee}`);
    out(`difference == value + fee: ${gas.equal}; receipt logs: ${gas.receiptLogs}; any log whose data equals the fee: ${gas.logWithFeeValue}`);
  }
  out();

  // 7b. who is credited the fees: the block's miner balance change vs logged flows vs the block's fees
  const feeBlockNumber = gas?.blockNumber ?? nativePick.row.blockNumber;
  const feeBlock = await client.getBlock({ blockNumber: feeBlockNumber });
  const miner = getAddress(feeBlock.miner);
  let feeTotal = 0n;
  let baseFeeTotal = 0n;
  let minerSent = 0;
  for (const h of feeBlock.transactions) {
    const rc = await client.getTransactionReceipt({ hash: h });
    feeTotal += rc.gasUsed * rc.effectiveGasPrice;
    baseFeeTotal += rc.gasUsed * (feeBlock.baseFeePerGas ?? 0n);
    if (getAddress(rc.from) === miner) minerSent += 1;
  }
  const minerBefore = await client.getBalance({ address: miner, blockNumber: feeBlockNumber - 1n });
  const minerAfter = await client.getBalance({ address: miner, blockNumber: feeBlockNumber });
  const loggedIn = nativeLogs.filter((r) => r.blockNumber === feeBlockNumber && r.to === miner).reduce((a, r) => a + r.value, 0n);
  const loggedOut = nativeLogs.filter((r) => r.blockNumber === feeBlockNumber && r.from === miner).reduce((a, r) => a + r.value, 0n);
  const minerNote = { blockNumber: feeBlockNumber.toString(), miner, minerTxsInBlock: String(minerSent), minerBalanceDelta: (minerAfter - minerBefore).toString(), loggedIn: loggedIn.toString(), loggedOut: loggedOut.toString(), blockFeesTotal: feeTotal.toString(), blockBaseFeePart: baseFeeTotal.toString() };
  out('== fee recipient (block miner) in block ' + feeBlockNumber);
  out(`miner ${miner}, txs sent by the miner in this block: ${minerSent}`);
  out(`miner balance delta ${minerAfter - minerBefore}; native logs in ${loggedIn}, out ${loggedOut}; sum of gasUsed x effectiveGasPrice ${feeTotal} (of which gasUsed x baseFee ${baseFeeTotal})`);
  out();

  // 8. historical state
  out('== historical state');
  const hist = {
    block: '1000',
    ethCall: await historical(async () => `decimals() = ${await client.readContract({ address: USDC, abi: erc20Abi, functionName: 'decimals', blockNumber: 1000n })}`),
    getBalance: await historical(async () => `${await client.getBalance({ address: nativePick.from, blockNumber: 1000n })}`),
    getBlock: await historical(async () => `hash ${(await client.getBlock({ blockNumber: 1000n })).hash}`),
  };
  for (const [name, o] of [['eth_call decimals() at block 1000', hist.ethCall], ['eth_getBalance at block 1000', hist.getBalance], ['eth_getBlockByNumber 1000', hist.getBlock]] as const)
    out(`${name}: ${o.outcome}${o.retried ? ' (after one retry)' : ''}: ${o.detail}`);
  out();

  // 9. machine-readable evidence
  const result = {
    probedAt: new Date().toISOString().slice(0, 10),
    rpc: RPC_URL,
    chainId: String(CHAIN_ID),
    headBlock: head.toString(),
    scanFromBlock: from.toString(),
    usdcDecimals: String(decimals),
    baseFeeWei: baseFee.toString(),
    codeLengthHex: { usdc: String(code.usdc), multicall3: String(code.multicall3), permit2: String(code.permit2), nativeEmitter: String(code.nativeEmitter) },
    getLogsRequests: { usdc: { ...scanSummary.usdc, log: usdcScan.requests }, nativeEmitter: { ...scanSummary.nativeEmitter, log: nativeScan.requests } },
    logCounts: { usdc: String(usdcLogs.length), nativeEmitter: String(nativeLogs.length) },
    testnetEmitsNativeEmitterLogs: emitsNative,
    pairing: { usdcLogs: String(usdcLogs.length), pairedAdjacent: String(paired), pairedTwoBefore: String(pairedTwoBefore), zeroValueNoNative: String(zeroValueNoNative), toZeroAddress: toZeroCounts, samples: shapeSamples, unpaired: unpaired.slice(0, 10).map((x) => ({ ...x, blockNumber: x.blockNumber.toString() })) },
    nativeOnlyTransfer: {
      txHash: nativeTx,
      blockNumber: nativePick.row.blockNumber.toString(),
      from: nativePick.from,
      to: nativePick.row.to,
      valueWei: nativePick.value.toString(),
      logs: nativeReceipt.logs.map((l) => ({ logIndex: String(l.logIndex), address: l.address, data: l.data })),
    },
    erc20Transfer: {
      txHash: erc20Tx,
      blockNumber: erc20Receipt.blockNumber.toString(),
      logs: erc20Receipt.logs.map((l) => ({ logIndex: String(l.logIndex), address: l.address, data: l.data })),
    },
    rounding: {
      block: balanceBlock.toString(),
      verdict: rounding,
      addressesRead: String(splits.length),
      samples: withRemainder.slice(0, 8).concat(splits.filter((x) => x.split.nativeMod1e12 === 0n).slice(0, 2)).map((s) => ({
        address: s.address,
        native: s.split.native.toString(),
        erc20: s.split.erc20.toString(),
        nativeDiv1e12: s.split.nativeDiv1e12.toString(),
        nativeMod1e12: s.split.nativeMod1e12.toString(),
        erc20EqualsFloor: s.split.erc20EqualsFloor,
      })),
    },
    gasFee:
      gas === null
        ? null
        : {
            txHash: gas.txHash,
            blockNumber: gas.blockNumber.toString(),
            sender: gas.sender,
            balanceBefore: gas.before.toString(),
            balanceAfter: gas.after.toString(),
            value: gas.value.toString(),
            gasUsed: gas.gasUsed.toString(),
            effectiveGasPrice: gas.effectiveGasPrice.toString(),
            fee: gas.fee.toString(),
            differenceEqualsValuePlusFee: gas.equal,
            receiptLogCount: String(gas.receiptLogs),
            anyLogEqualsFee: gas.logWithFeeValue,
          },
    feeRecipient: minerNote,
    historicalState: hist,
  };
  writeFileSync(new URL('arc-testnet-probe.json', FIXTURES), json(result) + '\n');
  out('saved packages/runner/test/fixtures/arc-testnet-probe.json');
}

/**
 * Signing part. Reads the key ONLY from PROBE_PRIVATE_KEY, refuses any chain other than 5042002, sends one native
 * transfer of 1 wei to PROBE_RECIPIENT and prints balances before and after plus the receipt.
 */
async function signingProbe(): Promise<void> {
  const key = process.env['PROBE_PRIVATE_KEY'];
  if (key === undefined || key === '') return fail('PROBE_PRIVATE_KEY is not set (it is read from the environment only)');
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return fail('PROBE_PRIVATE_KEY is not a 32-byte hex private key');
  const recipientRaw = process.env['PROBE_RECIPIENT'];
  if (recipientRaw === undefined || !isAddress(recipientRaw)) return fail('PROBE_RECIPIENT must be set to an address');
  const recipient = getAddress(recipientRaw);

  const client = await createVerifiedClient(RPC_URL, CHAIN_ID); // refuses any other chain id
  const account = privateKeyToAccount(key as Hex);
  if (account.address === recipient) return fail('PROBE_RECIPIENT must differ from the sender');
  out(`sender ${account.address}`);
  out(`recipient ${recipient}`);

  const read = async (a: Address, blockNumber: bigint): Promise<Split> => {
    const native = await client.getBalance({ address: a, blockNumber });
    const erc20 = await client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a], blockNumber });
    return { native, erc20, nativeDiv1e12: native / E12, nativeMod1e12: native % E12, erc20EqualsFloor: erc20 === native / E12 };
  };
  const show = (label: string, who: string, s: Split): void => {
    out(`${label} ${who}: native ${s.native}  erc20 ${s.erc20}  native/10^12 ${s.nativeDiv1e12}  native%10^12 ${s.nativeMod1e12}  erc20 == floor(native/10^12): ${s.erc20EqualsFloor}`);
  };

  const b0 = await client.getBlockNumber();
  out(`before (block ${b0})`);
  show('  ', 'sender   ', await read(account.address, b0));
  show('  ', 'recipient', await read(recipient, b0));

  const chain = defineChain({ id: CHAIN_ID, name: 'Arc Testnet', nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
  const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });
  const hash = await wallet.sendTransaction({ to: recipient, value: 1n }); // 1 wei = 10^-18 USDC
  out(`sent 1 wei, tx ${hash}`);
  const receipt = await client.waitForTransactionReceipt({ hash });
  out(`mined in block ${receipt.blockNumber}, status ${receipt.status}`);

  out(`after (block ${receipt.blockNumber})`);
  show('  ', 'sender   ', await read(account.address, receipt.blockNumber));
  show('  ', 'recipient', await read(recipient, receipt.blockNumber));
  out('receipt:');
  out(json(receipt));
}

const sign = process.argv.includes('--sign');
try {
  await (sign ? signingProbe() : readonlyProbe());
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
