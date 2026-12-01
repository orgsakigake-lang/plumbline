/**
 * Drizzle mirror of migrations/0001_schema.sql for typed queries. The SQL migrations are the
 * source of truth and are applied by migrate(), not drizzle-kit. Amounts are NUMERIC strings;
 * BIGINT columns are bigint.
 */
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const byteaArray = customType<{ data: Buffer[]; driverData: Buffer[] }>({ dataType: () => 'bytea[]' });
const id = (name: string) => bigint(name, { mode: 'bigint' });
const amount = (name: string, precision = 38) => numeric(name, { precision, scale: 0 });
const tstz = (name: string) => timestamp(name, { withTimezone: true });

export const postingDirection = pgEnum('posting_direction', ['DEBIT', 'CREDIT']);
export const entrySource = pgEnum('entry_source', ['CHAIN', 'MANUAL']);
export const entryType = pgEnum('entry_type', [
  'MINT', 'BURN', 'TRANSFER', 'DVP_DELIVERY', 'DVP_PAYMENT', 'FORCED_TRANSFER', 'RECOVERY',
  'PARTIAL_FREEZE', 'PARTIAL_UNFREEZE', 'NATIVE_MOVEMENT', 'ADJUSTMENT',
]);
export const accountClass = pgEnum('account_class', [
  'ISSUANCE', 'HOLDER_AVAILABLE', 'HOLDER_FROZEN', 'SETTLEMENT_CONTRACT', 'EXTERNAL_CASH', 'EXTERNAL_NATIVE', 'SUSPENSE',
]);
export const settlementStatus = pgEnum('settlement_status', ['SETTLED', 'CANCELLED']);
export const reconStatus = pgEnum('recon_status', ['MATCH', 'BREAK', 'ERROR']);

export const assets = pgTable('assets', {
  assetId: smallint('asset_id').primaryKey(),
  chainId: id('chain_id').notNull(),
  code: text('code').notNull(),
  contractAddress: bytea('contract_address'),
  decimals: smallint('decimals').notNull(),
}, (t) => [unique().on(t.chainId, t.code)]);

export const ledgerAccounts = pgTable('ledger_accounts', {
  accountId: id('account_id').primaryKey().generatedAlwaysAsIdentity(),
  chainId: id('chain_id').notNull(),
  assetId: smallint('asset_id').notNull(),
  class: accountClass('class').notNull(),
  wallet: bytea('wallet'),
  openedAtBlock: id('opened_at_block').notNull(),
});

export const chainEvents = pgTable('chain_events', {
  txHash: bytea('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  chainId: id('chain_id').notNull(),
  blockNumber: id('block_number').notNull(),
  txIndex: integer('tx_index').notNull(),
  blockHash: bytea('block_hash').notNull(),
  address: bytea('address').notNull(),
  eventName: text('event_name').notNull(),
  topics: byteaArray('topics').notNull(),
  data: bytea('data').notNull(),
  decoded: jsonb('decoded').notNull(),
}, (t) => [
  primaryKey({ columns: [t.txHash, t.logIndex] }),
  index('chain_events_order').on(t.chainId, t.blockNumber, t.txIndex, t.logIndex),
]);

export const settlements = pgTable('settlements', {
  settlementId: bytea('settlement_id').primaryKey(),
  chainId: id('chain_id').notNull(),
  status: settlementStatus('status').notNull(),
  seller: bytea('seller').notNull(),
  buyer: bytea('buyer').notNull(),
  tokenAmount: amount('token_amount'),
  usdcAmount: amount('usdc_amount'),
  nonce: amount('nonce', 78),
  blockNumber: id('block_number').notNull(),
  txIndex: integer('tx_index').notNull(),
  logIndex: integer('log_index').notNull(),
  txHash: bytea('tx_hash').notNull(),
});

export const journalEntries = pgTable('journal_entries', {
  entryId: id('entry_id').primaryKey().generatedAlwaysAsIdentity(),
  chainId: id('chain_id').notNull(),
  source: entrySource('source').notNull(),
  entryType: entryType('entry_type').notNull(),
  blockNumber: id('block_number').notNull(),
  txIndex: integer('tx_index'),
  logIndex: integer('log_index'),
  txHash: bytea('tx_hash'),
  blockHash: bytea('block_hash'),
  settlementId: bytea('settlement_id'),
  reasonCode: bytea('reason_code'),
  reversesEntryId: id('reverses_entry_id'),
  memo: text('memo'),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
});

export const journalPostings = pgTable('journal_postings', {
  postingId: id('posting_id').primaryKey().generatedAlwaysAsIdentity(),
  entryId: id('entry_id').notNull(),
  accountId: id('account_id').notNull(),
  assetId: smallint('asset_id').notNull(),
  direction: postingDirection('direction').notNull(),
  amount: amount('amount').notNull(),
});

export const indexerCheckpoints = pgTable('indexer_checkpoints', {
  chainId: id('chain_id').notNull(),
  fromBlock: id('from_block').notNull(),
  toBlock: id('to_block').notNull(),
  toBlockHash: bytea('to_block_hash').notNull(),
  entriesWritten: integer('entries_written').notNull(),
  runId: text('run_id').notNull(),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.chainId, t.fromBlock] })]);

export const reconSnapshots = pgTable('recon_snapshots', {
  snapshotId: id('snapshot_id').primaryKey().generatedAlwaysAsIdentity(),
  chainId: id('chain_id').notNull(),
  blockNumber: id('block_number').notNull(),
  blockHash: bytea('block_hash'),
  status: reconStatus('status').notNull(),
  onchainTotalSupply: amount('onchain_total_supply', 78),
  ledgerTotalSupply: amount('ledger_total_supply'),
  holdersChecked: integer('holders_checked').notNull().default(0),
  checks: jsonb('checks').notNull(),
  diffPayload: jsonb('diff_payload'),
  rpcEndpoint: text('rpc_endpoint').notNull(),
  runId: text('run_id').notNull(),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
});

export const reconResolutions = pgTable('recon_resolutions', {
  resolutionId: id('resolution_id').primaryKey().generatedAlwaysAsIdentity(),
  snapshotId: id('snapshot_id').notNull().unique(),
  resolvedBy: bytea('resolved_by').notNull(),
  note: text('note').notNull(),
  adjustingEntryId: id('adjusting_entry_id'),
  adjustmentHash: bytea('adjustment_hash'),
  signature: bytea('signature').notNull(),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
});

export const kycEvents = pgTable('kyc_events', {
  kycEventId: id('kyc_event_id').primaryKey().generatedAlwaysAsIdentity(),
  wallet: bytea('wallet').notNull(),
  status: text('status').notNull(),
  country: smallint('country'),
  evidenceHash: bytea('evidence_hash'),
  actor: bytea('actor').notNull(),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
});

/** prev_hash and row_hash are always set by the audit_chain() trigger; values supplied here are overwritten. */
export const auditLog = pgTable('audit_log', {
  seq: id('seq').primaryKey().generatedAlwaysAsIdentity(),
  actor: bytea('actor').notNull(),
  action: text('action').notNull(),
  payload: jsonb('payload').notNull(),
  prevHash: bytea('prev_hash').notNull(),
  rowHash: bytea('row_hash').notNull(),
  recordedAt: tstz('recorded_at').notNull().defaultNow(),
});

export const chainConfig = pgTable('chain_config', {
  chainId: id('chain_id').primaryKey(),
  startBlock: id('start_block').notNull(),
});

export const siweNonces = pgTable('siwe_nonces', {
  nonce: text('nonce').primaryKey(),
  wallet: bytea('wallet'),
  expiresAt: tstz('expires_at').notNull(),
  used: boolean('used').notNull().default(false),
});

export const syncDispatches = pgTable('sync_dispatches', {
  dispatchId: id('dispatch_id').primaryKey().generatedAlwaysAsIdentity(),
  chainId: id('chain_id').notNull(),
  requestedBy: bytea('requested_by'),
  status: text('status').notNull(),
  requestedAt: tstz('requested_at').notNull().defaultNow(),
});
