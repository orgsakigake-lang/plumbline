-- Invariant-enforcing triggers (design spec §7 "Triggers and constraints").
-- Every error raised here starts with "ledger: " and a stable, trigger-specific phrase.

-- 1. Balanced entries --------------------------------------------------------------------------
-- Deferred constraint triggers: at COMMIT, every entry that gained a row in this transaction must
-- have at least two postings and, per asset_id, debits = credits. An application that runs
-- SET CONSTRAINTS ALL IMMEDIATE only moves the check to the end of each statement; a posting
-- inserted afterwards queues a fresh check, so no ordering of SET CONSTRAINTS skips one.
CREATE FUNCTION assert_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n   bigint;
  bad record;
BEGIN
  SELECT count(*) INTO n FROM journal_postings WHERE entry_id = NEW.entry_id;
  IF n < 2 THEN
    RAISE EXCEPTION 'ledger: entry % has % posting(s), needs at least 2', NEW.entry_id, n
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT asset_id,
         coalesce(sum(amount) FILTER (WHERE direction = 'DEBIT'), 0)  AS debits,
         coalesce(sum(amount) FILTER (WHERE direction = 'CREDIT'), 0) AS credits
    INTO bad
    FROM journal_postings
   WHERE entry_id = NEW.entry_id
   GROUP BY asset_id
  HAVING coalesce(sum(amount) FILTER (WHERE direction = 'DEBIT'), 0)
      <> coalesce(sum(amount) FILTER (WHERE direction = 'CREDIT'), 0)
   ORDER BY asset_id
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger: entry % unbalanced for asset % (debits %, credits %)',
      NEW.entry_id, bad.asset_id, bad.debits, bad.credits
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_entries_balanced
  AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_entry_balanced();
CREATE CONSTRAINT TRIGGER journal_postings_balanced
  AFTER INSERT ON journal_postings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_entry_balanced();

-- 2. Sealed entries ----------------------------------------------------------------------------
-- A posting may only be added to an entry inserted by the current transaction: the entry row's
-- xmin (32-bit xid) must equal the current transaction's xid. pg_current_xact_id() is xid8
-- (epoch-qualified); its ::xid cast drops the epoch so the comparison is like for like.
-- SUBTRANSACTIONS (SAVEPOINTs, PL/pgSQL EXCEPTION blocks) ARE UNSUPPORTED INSIDE A LEDGER WRITE:
-- a row inserted in a subtransaction carries the subtransaction's xid and is treated as sealed.
-- (A false "open" would need an entry from exactly 2^32 transactions earlier; accepted.)
CREATE FUNCTION assert_entry_open() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_entries
                  WHERE entry_id = NEW.entry_id AND xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'ledger: entry % is sealed: postings must be inserted in the transaction that created it',
      NEW.entry_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER journal_postings_entry_open
  BEFORE INSERT ON journal_postings
  FOR EACH ROW EXECUTE FUNCTION assert_entry_open();

-- 3. Immutability ------------------------------------------------------------------------------
-- No UPDATE, DELETE or TRUNCATE on the append-only tables, whoever the caller is (the table
-- owner included; only a superuser or the owner can disable triggers, and ledger_app is neither).
-- No foreign key in this schema uses an ON DELETE / ON UPDATE action.
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger: % is append-only: % rejected', TG_TABLE_NAME, TG_OP;
END $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['journal_entries', 'journal_postings', 'chain_events', 'settlements',
                           'indexer_checkpoints', 'recon_snapshots', 'recon_resolutions', 'kyc_events',
                           'audit_log', 'chain_config']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_mutation()',
                   t || '_no_mutation', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()',
                   t || '_no_truncate', t);
  END LOOP;
END $$;

-- 4. Contiguous checkpoints --------------------------------------------------------------------
-- from_block must be the chain's MAX(to_block) + 1, or chain_config.start_block for the first
-- checkpoint. A per-chain transaction advisory lock is taken before reading MAX(to_block), so a
-- concurrent writer waits and then (READ COMMITTED: fresh snapshot per statement) sees the first
-- writer's row. Under REPEATABLE READ a stale MAX can only reproduce the first writer's from_block,
-- which the primary key (chain_id, from_block) rejects.
CREATE FUNCTION assert_checkpoint_contiguous() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  start_at bigint;
  prev_to  bigint;
  expected bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('arc-dvp ledger checkpoint ' || NEW.chain_id, 0));
  SELECT start_block INTO start_at FROM chain_config WHERE chain_id = NEW.chain_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger: chain % has no chain_config row', NEW.chain_id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT max(to_block) INTO prev_to FROM indexer_checkpoints WHERE chain_id = NEW.chain_id;
  expected := CASE WHEN prev_to IS NULL THEN start_at ELSE prev_to + 1 END;
  IF NEW.from_block <> expected THEN
    RAISE EXCEPTION 'ledger: checkpoint for chain % must start at block %, got %',
      NEW.chain_id, expected, NEW.from_block
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER indexer_checkpoints_contiguous
  BEFORE INSERT ON indexer_checkpoints
  FOR EACH ROW EXECUTE FUNCTION assert_checkpoint_contiguous();

-- 5. Audit chain -------------------------------------------------------------------------------
-- prev_hash = previous row's row_hash (32 zero bytes for the first row);
-- row_hash  = sha256(prev_hash || actor || utf8(action) || utf8(payload::text)).
-- Caller-supplied hashes are overwritten. Under a table-wide transaction advisory lock, seq is
-- re-drawn so that seq order is chain order even when writers drew their default seq values in a
-- different order than they acquired the lock. The unique index on prev_hash makes a fork (two
-- rows chained to the same predecessor, e.g. from a stale REPEATABLE READ snapshot) impossible.
CREATE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev bytea;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('arc-dvp ledger audit_log', 0));
  NEW.seq := nextval(pg_get_serial_sequence('audit_log', 'seq'));
  SELECT row_hash INTO prev FROM audit_log ORDER BY seq DESC LIMIT 1;
  NEW.prev_hash := coalesce(prev, decode(repeat('00', 32), 'hex'));
  NEW.row_hash := sha256(NEW.prev_hash || NEW.actor || convert_to(NEW.action, 'UTF8')
                         || convert_to(NEW.payload::text, 'UTF8'));
  RETURN NEW;
END $$;

CREATE TRIGGER audit_log_chain
  BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_chain();

CREATE UNIQUE INDEX audit_log_prev_hash_uq ON audit_log (prev_hash);
