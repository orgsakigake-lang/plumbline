-- Ledger schema. Lines up to the chain_config table are the DDL of
-- docs/superpowers/specs/2026-12-01-arc-treasury-dvp-design.md §7, verbatim.

CREATE TYPE posting_direction AS ENUM ('DEBIT','CREDIT');
CREATE TYPE entry_source      AS ENUM ('CHAIN','MANUAL');
CREATE TYPE entry_type        AS ENUM ('MINT','BURN','TRANSFER','DVP_DELIVERY','DVP_PAYMENT',
                                       'FORCED_TRANSFER','RECOVERY','PARTIAL_FREEZE','PARTIAL_UNFREEZE',
                                       'NATIVE_MOVEMENT','ADJUSTMENT');
CREATE TYPE account_class     AS ENUM ('ISSUANCE','HOLDER_AVAILABLE','HOLDER_FROZEN',
                                       'SETTLEMENT_CONTRACT','EXTERNAL_CASH','EXTERNAL_NATIVE','SUSPENSE');
CREATE TYPE settlement_status AS ENUM ('SETTLED','CANCELLED');
CREATE TYPE recon_status      AS ENUM ('MATCH','BREAK','ERROR');

CREATE TABLE assets (
  asset_id         SMALLINT PRIMARY KEY,
  chain_id         BIGINT   NOT NULL,
  code             TEXT     NOT NULL,          -- 'TTBILL' | 'USDC' | 'USDC_NATIVE'
  contract_address BYTEA    CHECK (contract_address IS NULL OR octet_length(contract_address) = 20),
  decimals         SMALLINT NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  UNIQUE (chain_id, code)
);

CREATE TABLE ledger_accounts (
  account_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id        BIGINT        NOT NULL,
  asset_id        SMALLINT      NOT NULL REFERENCES assets,
  class           account_class NOT NULL,
  wallet          BYTEA         CHECK (wallet IS NULL OR octet_length(wallet) = 20),
  opened_at_block BIGINT        NOT NULL,
  UNIQUE NULLS NOT DISTINCT (chain_id, asset_id, class, wallet),
  UNIQUE (account_id, asset_id)
);

CREATE TABLE chain_events (                     -- every decoded log the indexer consumed
  tx_hash      BYTEA  NOT NULL CHECK (octet_length(tx_hash) = 32),
  log_index    INT    NOT NULL,
  chain_id     BIGINT NOT NULL,
  block_number BIGINT NOT NULL,
  tx_index     INT    NOT NULL,
  block_hash   BYTEA  NOT NULL,
  address      BYTEA  NOT NULL,
  event_name   TEXT   NOT NULL,
  topics       BYTEA[] NOT NULL,
  data         BYTEA  NOT NULL,
  decoded      JSONB  NOT NULL,                 -- integers as decimal strings
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX chain_events_order ON chain_events (chain_id, block_number, tx_index, log_index);

CREATE TABLE settlements (
  settlement_id BYTEA PRIMARY KEY CHECK (octet_length(settlement_id) = 32),
  chain_id      BIGINT NOT NULL,
  status        settlement_status NOT NULL,
  seller        BYTEA NOT NULL,
  buyer         BYTEA NOT NULL,
  token_amount  NUMERIC(38,0),                  -- NULL when CANCELLED
  usdc_amount   NUMERIC(38,0),
  nonce         NUMERIC(78,0),
  block_number  BIGINT NOT NULL,
  tx_index      INT    NOT NULL,
  log_index     INT    NOT NULL,
  tx_hash       BYTEA  NOT NULL,
  UNIQUE (tx_hash, log_index),
  FOREIGN KEY (tx_hash, log_index) REFERENCES chain_events
);

CREATE TABLE journal_entries (
  entry_id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id          BIGINT       NOT NULL,
  source            entry_source NOT NULL,
  entry_type        entry_type   NOT NULL,
  block_number      BIGINT       NOT NULL,      -- for MANUAL: the block the entry takes effect at
  tx_index          INT,
  log_index         INT,
  tx_hash           BYTEA,
  block_hash        BYTEA,
  settlement_id     BYTEA REFERENCES settlements,
  reason_code       BYTEA,
  reverses_entry_id BIGINT REFERENCES journal_entries,
  memo              TEXT,
  recorded_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT journal_entries_log_uq UNIQUE (tx_hash, log_index),
  CONSTRAINT journal_entries_source_ck CHECK (
    (source = 'CHAIN'  AND tx_hash IS NOT NULL AND log_index IS NOT NULL AND tx_index IS NOT NULL
                       AND block_hash IS NOT NULL AND entry_type <> 'ADJUSTMENT')
 OR (source = 'MANUAL' AND tx_hash IS NULL AND log_index IS NULL AND tx_index IS NULL
                       AND entry_type = 'ADJUSTMENT' AND memo IS NOT NULL)),
  FOREIGN KEY (tx_hash, log_index) REFERENCES chain_events
);
CREATE INDEX journal_entries_order ON journal_entries (chain_id, block_number, tx_index, log_index, entry_id);

CREATE TABLE journal_postings (
  posting_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id   BIGINT   NOT NULL REFERENCES journal_entries,
  account_id BIGINT   NOT NULL,
  asset_id   SMALLINT NOT NULL,
  direction  posting_direction NOT NULL,
  amount     NUMERIC(38,0)     NOT NULL CHECK (amount > 0),
  FOREIGN KEY (account_id, asset_id) REFERENCES ledger_accounts (account_id, asset_id)
);
CREATE INDEX journal_postings_account ON journal_postings (account_id);
CREATE INDEX journal_postings_entry   ON journal_postings (entry_id);

CREATE TABLE indexer_checkpoints (              -- append-only: one row per committed batch
  chain_id        BIGINT NOT NULL,
  from_block      BIGINT NOT NULL,
  to_block        BIGINT NOT NULL CHECK (to_block >= from_block),
  to_block_hash   BYTEA  NOT NULL,
  entries_written INT    NOT NULL,
  run_id          TEXT   NOT NULL,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, from_block)
);

CREATE TABLE recon_snapshots (
  snapshot_id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id              BIGINT NOT NULL,
  block_number          BIGINT NOT NULL,
  block_hash            BYTEA,
  status                recon_status NOT NULL,
  onchain_total_supply  NUMERIC(78,0),
  ledger_total_supply   NUMERIC(38,0),
  holders_checked       INT   NOT NULL DEFAULT 0,
  checks                JSONB NOT NULL,         -- per-check pass/fail summary
  diff_payload          JSONB,                  -- required when status <> 'MATCH'
  rpc_endpoint          TEXT  NOT NULL,
  run_id                TEXT  NOT NULL,
  recorded_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status = 'MATCH' OR diff_payload IS NOT NULL)
);

CREATE TABLE recon_resolutions (
  resolution_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot_id        BIGINT NOT NULL UNIQUE REFERENCES recon_snapshots,  -- the latest BREAK; covers it and every earlier unresolved BREAK
  resolved_by        BYTEA  NOT NULL CHECK (octet_length(resolved_by) = 20),
  note               TEXT   NOT NULL,
  adjusting_entry_id BIGINT REFERENCES journal_entries,
  adjustment_hash    BYTEA,                     -- keccak256 of the canonical postings of the adjustment, 32 zero bytes if none
  signature          BYTEA  NOT NULL,           -- EIP-712 signature over (chain_id, snapshot_id, note, adjustment_hash)
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE kyc_events (                       -- off-chain KYC state; no PII
  kyc_event_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wallet        BYTEA NOT NULL CHECK (octet_length(wallet) = 20),
  status        TEXT  NOT NULL CHECK (status IN ('SUBMITTED','APPROVED','REJECTED','REVOKED')),
  country       SMALLINT,
  evidence_hash BYTEA,
  actor         BYTEA NOT NULL,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (                        -- hash-chained
  seq         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor       BYTEA NOT NULL,
  action      TEXT  NOT NULL,
  payload     JSONB NOT NULL,
  prev_hash   BYTEA NOT NULL,
  row_hash    BYTEA NOT NULL,                   -- sha256(prev_hash || actor || action || payload)
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------
-- Additions beyond the §7 DDL.

-- One row per chain: the block the first indexer checkpoint must start at. Insert-only
-- (immutable, see 0002_triggers.sql).
CREATE TABLE chain_config (
  chain_id    BIGINT PRIMARY KEY,
  start_block BIGINT NOT NULL
);

-- Operational tables. Not financial records: mutable by the application role.
CREATE TABLE siwe_nonces (
  nonce      TEXT PRIMARY KEY,
  wallet     BYTEA,
  expires_at TIMESTAMPTZ NOT NULL,
  used       BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE sync_dispatches (
  dispatch_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id     BIGINT NOT NULL,
  requested_by BYTEA,
  status       TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
