import {
  atomicDvPSettlementAbi,
  identityRegistryAbi,
  roleRegistryAbi,
  treasuryTokenAbi,
  type Config,
} from '@arc-dvp/core';
import { decodeEventLog, erc20Abi, getAddress, toEventSelector, type Abi, type AbiEvent, type Address, type Log } from 'viem';
import { PendingLogError, RemovedLogError, UnknownEventError, type ChainEventRow } from './types.js';

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');

interface Source {
  abi: Abi;
  /** USDC and the native emitter: only `Transfer` logs are kept, everything else is dropped. */
  transfersOnly: boolean;
}

function sources(cfg: Config): Map<string, Source> {
  const m = new Map<string, Source>();
  // Cash emitters first so a tracked contract configured at the same address wins (fail closed).
  m.set(cfg.usdc.toLowerCase(), { abi: erc20Abi, transfersOnly: true });
  if (cfg.nativeTransferLog !== null) m.set(cfg.nativeTransferLog.toLowerCase(), { abi: erc20Abi, transfersOnly: true });
  m.set(cfg.token.toLowerCase(), { abi: treasuryTokenAbi as Abi, transfersOnly: false });
  m.set(cfg.settlement.toLowerCase(), { abi: atomicDvPSettlementAbi as Abi, transfersOnly: false });
  m.set(cfg.identityRegistry.toLowerCase(), { abi: identityRegistryAbi as Abi, transfersOnly: false });
  m.set(cfg.roleRegistry.toLowerCase(), { abi: roleRegistryAbi as Abi, transfersOnly: false });
  return m;
}

function convert(type: string, v: unknown): string | boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'bigint' || typeof v === 'number') return v.toString(10);
  if (typeof v === 'string') return type === 'address' ? getAddress(v) : v;
  throw new UnknownEventError(`cannot store an argument of type ${type}`);
}

/**
 * Decodes the logs emitted by the configured contracts. Logs from other emitters are dropped; from USDC and
 * the native-transfer emitter only `Transfer` logs are kept. A tracked contract's log that does not decode
 * against its ABI throws (an event the ledger does not understand must stop the indexer, never vanish).
 * Any log flagged `removed: true`, from any emitter, throws RemovedLogError.
 */
export function decodeLogs(logs: Log[], cfg: Config): ChainEventRow[] {
  const bySource = sources(cfg);
  const rows: ChainEventRow[] = [];
  for (const log of logs) {
    const { blockNumber, blockHash, transactionHash, transactionIndex, logIndex } = log;
    if (log.removed) throw new RemovedLogError(`log ${String(transactionHash)}:${String(logIndex)} was removed by a reorg`);
    if (blockNumber === null || blockHash === null || transactionHash === null || transactionIndex === null || logIndex === null) {
      throw new PendingLogError(`log ${String(transactionHash)}:${String(logIndex)} is pending`);
    }
    const src = bySource.get(log.address.toLowerCase());
    if (src === undefined) continue;
    if (src.transfersOnly && log.topics[0] !== TRANSFER_TOPIC) continue;

    const address: Address = getAddress(log.address);
    let eventName: string | undefined;
    let args: unknown;
    try {
      ({ eventName, args } = decodeEventLog({ abi: src.abi, data: log.data, topics: log.topics, strict: true }));
    } catch (cause) {
      throw new UnknownEventError(`log ${transactionHash}:${logIndex} from ${address} does not decode`, { cause });
    }
    if (eventName === undefined) throw new UnknownEventError(`log ${transactionHash}:${logIndex} from ${address} has no event name`);
    const item = src.abi.find((x): x is AbiEvent => x.type === 'event' && x.name === eventName);
    if (item === undefined) throw new UnknownEventError(`event ${eventName} missing from ABI of ${address}`);
    const values = (args ?? {}) as Record<string, unknown>;
    const decoded: Record<string, string | boolean> = {};
    for (const input of item.inputs) {
      const name = input.name;
      if (name === undefined || name === '') throw new UnknownEventError(`event ${eventName} has an unnamed argument`);
      decoded[name] = convert(input.type, values[name]);
    }
    rows.push({
      blockNumber,
      blockHash,
      txIndex: transactionIndex,
      logIndex,
      txHash: transactionHash,
      address,
      eventName,
      topics: [...log.topics],
      data: log.data,
      decoded,
    });
  }
  return rows;
}
