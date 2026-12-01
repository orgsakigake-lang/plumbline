import {
  atomicDvPSettlementAbi,
  identityRegistryAbi,
  roleRegistryAbi,
  treasuryTokenAbi,
  type Config,
} from '@arc-dvp/core';
import {
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  getAddress,
  hexToBigInt,
  hexToNumber,
  pad,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
  type Log,
} from 'viem';

export const TOKEN = getAddress('0x1000000000000000000000000000000000000001');
export const SETTLEMENT = getAddress('0x2000000000000000000000000000000000000002');
export const IDENTITY = getAddress('0x3000000000000000000000000000000000000003');
export const ROLES = getAddress('0x4000000000000000000000000000000000000004');
export const USDC = getAddress('0x3600000000000000000000000000000000000000');
export const NATIVE = getAddress('0xfffffffffffffffffffffffffffffffffffffffe');
export const ZERO = getAddress('0x0000000000000000000000000000000000000000');

export const ALICE = getAddress('0xa11ce00000000000000000000000000000000a11');
export const BOB = getAddress('0xb0b0000000000000000000000000000000000b0b');
export const CAROL = getAddress('0xca401000000000000000000000000000000ca401');
export const OPERATOR = getAddress('0x0be4a704000000000000000000000000000000be');

export const REASON = pad('0x0c0de', { size: 32 });
export const SID1 = pad('0x5e771', { size: 32 });
export const SID2 = pad('0x5e772', { size: 32 });
export const E12 = 10n ** 12n;

export function cfg(over: Partial<Config> = {}): Config {
  return {
    chainId: 5042002,
    rpcUrls: ['http://localhost:8545'],
    finalityDepth: 0n,
    startBlock: 0n,
    logRangeSize: 1000n,
    maxStalenessBlocks: 10n,
    databaseUrl: 'postgres://unused',
    dbDriver: 'pg',
    token: TOKEN,
    settlement: SETTLEMENT,
    identityRegistry: IDENTITY,
    roleRegistry: ROLES,
    usdc: USDC,
    nativeTransferLog: NATIVE,
    multicall3: getAddress('0xca11bde05977b3631167028862be2a173976ca11'),
    ...over,
  };
}

/** Encodes one event log from an ABI, the way a node would return it. */
export function encodeLog(address: Address, abi: Abi, eventName: string, args: Record<string, unknown>): { address: Address; topics: Hex[]; data: Hex } {
  const ev = abi.find((x): x is AbiEvent => x.type === 'event' && x.name === eventName);
  if (ev === undefined) throw new Error(`no event ${eventName}`);
  const topics = encodeEventTopics({ abi: [ev], eventName, args } as never) as Hex[];
  const nonIndexed = ev.inputs.filter((i) => i.indexed !== true);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name ?? ''])) as Hex;
  return { address, topics, data };
}

/** Builds the logs of one transaction, assigning ascending logIndex values. */
export class TxBuilder {
  readonly logs: Log[] = [];
  constructor(
    readonly txHash: Hex = pad('0x7a01', { size: 32 }),
    readonly blockNumber = 100n,
    readonly txIndex = 3,
    public nextLogIndex = 0,
  ) {}

  raw(l: { address: Address; topics: Hex[]; data: Hex }): number {
    const logIndex = this.nextLogIndex++;
    this.logs.push({
      address: l.address,
      topics: l.topics as [Hex, ...Hex[]],
      data: l.data,
      blockHash: pad('0xb10c', { size: 32 }),
      blockNumber: this.blockNumber,
      transactionHash: this.txHash,
      transactionIndex: this.txIndex,
      logIndex,
      removed: false,
    });
    return logIndex;
  }

  token(eventName: string, args: Record<string, unknown>): number {
    return this.raw(encodeLog(TOKEN, treasuryTokenAbi as Abi, eventName, args));
  }
  settlement(eventName: string, args: Record<string, unknown>, at: Address = SETTLEMENT): number {
    return this.raw(encodeLog(at, atomicDvPSettlementAbi as Abi, eventName, args));
  }
  identity(eventName: string, args: Record<string, unknown>): number {
    return this.raw(encodeLog(IDENTITY, identityRegistryAbi as Abi, eventName, args));
  }
  roles(eventName: string, args: Record<string, unknown>): number {
    return this.raw(encodeLog(ROLES, roleRegistryAbi as Abi, eventName, args));
  }
  usdc(from: Address, to: Address, value: bigint): number {
    return this.raw(encodeLog(USDC, erc20Abi, 'Transfer', { from, to, value }));
  }
  native(from: Address, to: Address, value: bigint): number {
    return this.raw(encodeLog(NATIVE, erc20Abi, 'Transfer', { from, to, value }));
  }
  /** An Arc ERC-20 USDC transfer: the 18-dec native log, then the 6-dec USDC log. Returns the USDC log index. */
  usdcPaired(from: Address, to: Address, value6: bigint): number {
    this.native(from, to, value6 * E12);
    return this.usdc(from, to, value6);
  }

  // ---- legal transaction shapes -------------------------------------------------------------
  mint(to: Address, value: bigint): number {
    return this.token('Transfer', { from: ZERO, to, value });
  }
  burn(from: Address, value: bigint): number {
    return this.token('Transfer', { from, to: ZERO, value });
  }
  transfer(from: Address, to: Address, value: bigint): number {
    return this.token('Transfer', { from, to, value });
  }
  freeze(wallet: Address, amount: bigint): number {
    return this.token('TokensFrozen', { wallet, amount });
  }
  unfreeze(wallet: Address, amount: bigint): number {
    return this.token('TokensUnfrozen', { wallet, amount });
  }
  forced(from: Address, to: Address, amount: bigint, shortfall: bigint): void {
    if (shortfall > 0n) this.unfreeze(from, shortfall);
    this.transfer(from, to, amount);
    this.token('ForcedTransfer', { from, to, amount, reasonCode: REASON, operator: OPERATOR });
  }
  recovery(lost: Address, next: Address, amount: bigint, frozen: bigint, lostWasFrozen: boolean): void {
    if (frozen > 0n) this.unfreeze(lost, frozen);
    this.transfer(lost, next, amount);
    this.token('RecoverySuccess', { lostWallet: lost, newWallet: next, amount, reasonCode: REASON, operator: OPERATOR });
    if (frozen > 0n) this.freeze(next, frozen);
    if (lostWasFrozen) this.token('AddressFrozen', { wallet: next, isFrozen: true, by: OPERATOR });
  }
  settle(id: Hex, seller: Address, buyer: Address, tokenAmount: bigint, usdcAmount: bigint, nonce: bigint, withNative: boolean): void {
    this.transfer(seller, buyer, tokenAmount);
    if (withNative) this.usdcPaired(buyer, seller, usdcAmount);
    else this.usdc(buyer, seller, usdcAmount);
    this.settlement('SettlementExecuted', { settlementId: id, seller, buyer, tokenAmount, usdcAmount, nonce });
  }
  donation(from: Address, value6: bigint, withNative: boolean): void {
    if (withNative) this.usdcPaired(from, SETTLEMENT, value6);
    else this.usdc(from, SETTLEMENT, value6);
  }
}

interface CastLog {
  address: string;
  topics: string[];
  data: string;
  blockHash: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed: boolean;
}

/** Converts the logs of a `cast receipt --json` receipt into viem Log objects. */
export function castReceiptLogs(receipt: { logs: CastLog[] }): Log[] {
  return receipt.logs.map((l) => ({
    address: l.address as Address,
    topics: l.topics as [Hex, ...Hex[]],
    data: l.data as Hex,
    blockHash: l.blockHash as Hex,
    blockNumber: hexToBigInt(l.blockNumber as Hex),
    transactionHash: l.transactionHash as Hex,
    transactionIndex: hexToNumber(l.transactionIndex as Hex),
    logIndex: hexToNumber(l.logIndex as Hex),
    removed: l.removed,
  }));
}
