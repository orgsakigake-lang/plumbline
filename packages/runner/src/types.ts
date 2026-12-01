import type { Address, Hex } from 'viem';

export type AssetCode = 'TTBILL' | 'USDC' | 'USDC_NATIVE';
export type AccountClass =
  | 'ISSUANCE'
  | 'HOLDER_AVAILABLE'
  | 'HOLDER_FROZEN'
  | 'SETTLEMENT_CONTRACT'
  | 'EXTERNAL_CASH'
  | 'EXTERNAL_NATIVE'
  | 'SUSPENSE';
/** Entry types the classifier produces from chain logs (ADJUSTMENT is manual-only and never produced here). */
export type EntryType =
  | 'MINT'
  | 'BURN'
  | 'TRANSFER'
  | 'DVP_DELIVERY'
  | 'DVP_PAYMENT'
  | 'FORCED_TRANSFER'
  | 'RECOVERY'
  | 'PARTIAL_FREEZE'
  | 'PARTIAL_UNFREEZE'
  | 'NATIVE_MOVEMENT';

export interface AccountRef {
  asset: AssetCode;
  class: AccountClass;
  wallet: Address | null;
}
export interface PostingDraft {
  account: AccountRef;
  direction: 'DEBIT' | 'CREDIT';
  amount: bigint;
}
export interface Anchor {
  blockNumber: bigint;
  blockHash: Hex;
  txIndex: number;
  logIndex: number;
  txHash: Hex;
}
export interface EntryDraft {
  entryType: EntryType;
  anchor: Anchor;
  settlementId: Hex | null;
  reasonCode: Hex | null;
  postings: PostingDraft[];
}
export interface ChainEventRow extends Anchor {
  address: Address;
  eventName: string;
  topics: Hex[];
  data: Hex;
  decoded: Record<string, string | boolean>;
}
export interface SettlementRow extends Anchor {
  settlementId: Hex;
  status: 'SETTLED' | 'CANCELLED';
  seller: Address;
  buyer: Address;
  tokenAmount: bigint | null;
  usdcAmount: bigint | null;
  nonce: bigint;
}
export interface ClassifiedTx {
  events: ChainEventRow[];
  settlements: SettlementRow[];
  entries: EntryDraft[];
}

/** A log is not yet mined (null block/tx/log coordinates): it must not be classified. */
export class PendingLogError extends Error {
  override name = 'PendingLogError';
}
/** A log the node flags as `removed: true` (its block left the canonical chain). Fail closed. */
export class RemovedLogError extends Error {
  override name = 'RemovedLogError';
}
/** A log from a tracked contract that does not decode against that contract's ABI. Fail closed. */
export class UnknownEventError extends Error {
  override name = 'UnknownEventError';
}
/** The logs of a transaction cannot be mapped to the posting rules. The batch must not commit. */
export class ClassificationError extends Error {
  override name = 'ClassificationError';
}
