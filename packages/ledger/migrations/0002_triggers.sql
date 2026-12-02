-- Invariant-enforcing triggers (design spec §7 "Triggers and constraints").
-- Every error raised here starts with "ledger: " and a stable, trigger-specific phrase.
--
-- Name resolution hardening: every function pins `SET search_path = pg_catalog, public, pg_temp`
-- AND schema-qualifies every relation, sequence and function it references. Without both, any
-- role with TEMP (PUBLIC has it by default) could create e.g. a temp `journal_postings` that
-- shadows the real table inside these checks (pg_temp is otherwise searched first for relations
-- and types). Listing pg_temp explicitly last disables that shadowing; the qualification makes
-- each reference unambiguous even if the path were changed. Operators and types resolve through
-- the pinned path (pg_catalog first).

-- 1. Balanced entries --------------------------------------------------------------------------
-- Deferred constraint triggers: at COMMIT, every entry that gained a row in this transaction must
-- have at least two postings and, per asset_id, debits = credits. An application that runs
-- SET CONSTRAINTS ALL IMMEDIATE only moves the check to the end of each statement; a posting
-- inserted afterwards queues a fresh check, so no ordering of SET CONSTRAINTS skips one.
CREATE FUNCTION public.assert_entry_balanced() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n   bigint;
  bad record;
BEGIN
  SELECT pg_catalog.count(*) INTO n FROM public.journal_postings WHERE entry_id = NEW.entry_id;
  IF n < 2 THEN
    RAISE EXCEPTION 'ledger: entry % has % posting(s), needs at least 2', NEW.entry_id, n
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.asset_id,
         coalesce(pg_catalog.sum(p.amount) FILTER (WHERE p.direction = 'DEBIT'), 0)  AS debits,
         coalesce(pg_catalog.sum(p.amount) FILTER (WHERE p.direction = 'CREDIT'), 0) AS credits
    INTO bad
    FROM public.journal_postings p
   WHERE p.entry_id = NEW.entry_id
   GROUP BY p.asset_id
  HAVING coalesce(pg_catalog.sum(p.amount) FILTER (WHERE p.direction = 'DEBIT'), 0)
      <> coalesce(pg_catalog.sum(p.amount) FILTER (WHERE p.direction = 'CREDIT'), 0)
   ORDER BY p.asset_id
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger: entry % unbalanced for asset % (debits %, credits %)',
      NEW.entry_id, bad.asset_id, bad.debits, bad.credits
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_entries_balanced
  AFTER INSERT ON public.journal_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_entry_balanced();
CREATE CONSTRAINT TRIGGER journal_postings_balanced
  AFTER INSERT ON public.journal_postings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_entry_balanced();

-- 2. Sealed entries (and posting/entry chain agreement) ----------------------------------------
-- A posting may only be added to an entry inserted by the current transaction: the entry row's
-- xmin (32-bit xid) must equal the current transaction's xid. pg_current_xact_id() is xid8
-- (epoch-qualified) and always the TOP-LEVEL transaction's id; its ::xid cast drops the epoch so
-- the comparison is like for like.
-- SUBTRANSACTIONS (SAVEPOINTs, PL/pgSQL EXCEPTION blocks) ARE UNSUPPORTED INSIDE A LEDGER WRITE:
-- an entry inserted in a subtransaction carries the subtransaction's xid and is treated as sealed
-- (fails closed). A false "open" would need an entry from exactly 2^32 transactions earlier.
-- The posting's account must also belong to the entry's chain. (A missing account is left to the
-- (account_id, asset_id) foreign key to report.)
CREATE FUNCTION public.assert_entry_open() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  entry_chain   bigint;
  account_chain bigint;
BEGIN
  SELECT e.chain_id INTO entry_chain
    FROM public.journal_entries e
   WHERE e.entry_id = NEW.entry_id AND e.xmin = pg_catalog.pg_current_xact_id()::pg_catalog.xid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger: entry % is sealed: postings must be inserted in the transaction that created it',
      NEW.entry_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.chain_id INTO account_chain FROM public.ledger_accounts a WHERE a.account_id = NEW.account_id;
  IF FOUND AND account_chain <> entry_chain THEN
    RAISE EXCEPTION 'ledger: posting account chain mismatch: entry % is on chain %, account % on chain %',
      NEW.entry_id, entry_chain, NEW.account_id, account_chain
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER journal_postings_entry_open
  BEFORE INSERT ON public.journal_postings
  FOR EACH ROW EXECUTE FUNCTION public.assert_entry_open();

-- 3. Immutability ------------------------------------------------------------------------------
-- No UPDATE, DELETE or TRUNCATE on the append-only tables and the insert-only reference data
-- (assets, ledger_accounts: an UPDATE of an account's class would flip the sign of its balance), whoever the caller is (the table
-- owner included; only a superuser or the owner can disable triggers, and ledger_app is neither).
-- No foreign key in this schema uses an ON DELETE / ON UPDATE action.
CREATE FUNCTION public.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ledger: % is append-only: % rejected', TG_TABLE_NAME, TG_OP;
END $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['journal_entries', 'journal_postings', 'chain_events', 'settlements',
                           'indexer_checkpoints', 'recon_snapshots', 'recon_resolutions', 'kyc_events',
                           'audit_log', 'chain_config', 'assets', 'ledger_accounts']
  LOOP
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()',
      t || '_no_mutation', t);
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()',
      t || '_no_truncate', t);
  END LOOP;
END $$;

-- 4. Contiguous checkpoints --------------------------------------------------------------------
-- from_block must be the chain's MAX(to_block) + 1, or chain_config.start_block for the first
-- checkpoint. A per-chain transaction advisory lock is taken before reading MAX(to_block), so a
-- concurrent writer waits and then (READ COMMITTED: fresh snapshot per statement) sees the first
-- writer's row. Under REPEATABLE READ a stale MAX can only reproduce the first writer's from_block,
-- which the primary key (chain_id, from_block) rejects.
CREATE FUNCTION public.assert_checkpoint_contiguous() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  start_at bigint;
  prev_to  bigint;
  expected bigint;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('arc-dvp ledger checkpoint ' || NEW.chain_id, 0));
  SELECT c.start_block INTO start_at FROM public.chain_config c WHERE c.chain_id = NEW.chain_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger: chain % has no chain_config row', NEW.chain_id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT pg_catalog.max(k.to_block) INTO prev_to FROM public.indexer_checkpoints k WHERE k.chain_id = NEW.chain_id;
  expected := CASE WHEN prev_to IS NULL THEN start_at ELSE prev_to + 1 END;
  IF NEW.from_block <> expected THEN
    RAISE EXCEPTION 'ledger: checkpoint for chain % must start at block %, got %',
      NEW.chain_id, expected, NEW.from_block
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER indexer_checkpoints_contiguous
  BEFORE INSERT ON public.indexer_checkpoints
  FOR EACH ROW EXECUTE FUNCTION public.assert_checkpoint_contiguous();

-- 5. Audit chain -------------------------------------------------------------------------------
-- prev_hash = previous row's row_hash (32 zero bytes for the first row);
-- row_hash  = sha256(prev_hash || actor || utf8(action) || utf8(payload::text)).
-- Caller-supplied hashes are overwritten. Under a table-wide transaction advisory lock, seq is
-- re-drawn so that seq order is chain order even when writers drew their default seq values in a
-- different order than they acquired the lock. The unique index on prev_hash makes a fork (two
-- rows chained to the same predecessor, e.g. from a stale REPEATABLE READ snapshot) impossible.
CREATE FUNCTION public.audit_chain() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  prev bytea;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('arc-dvp ledger audit_log', 0));
  NEW.seq := pg_catalog.nextval('public.audit_log_seq_seq'::pg_catalog.regclass);
  SELECT l.row_hash INTO prev FROM public.audit_log l ORDER BY l.seq DESC LIMIT 1;
  NEW.prev_hash := coalesce(prev, pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex'));
  NEW.row_hash := pg_catalog.sha256(NEW.prev_hash || NEW.actor || pg_catalog.convert_to(NEW.action, 'UTF8')
                                    || pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
  RETURN NEW;
END $$;

CREATE TRIGGER audit_log_chain
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_chain();

CREATE UNIQUE INDEX audit_log_prev_hash_uq ON public.audit_log (prev_hash);

-- 6. Resolutions target the latest BREAK -------------------------------------------------------
-- A resolution must reference a BREAK snapshot, and the latest BREAK of that snapshot's chain at
-- insert time (it covers that BREAK and every earlier one). Resolving a MATCH or ERROR, or an
-- older BREAK while a newer one exists, would otherwise let settlement_gate open over an
-- unresolved BREAK. A missing snapshot is left to the foreign key to report.
CREATE FUNCTION public.assert_resolution_target() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  snap   record;
  latest bigint;
BEGIN
  SELECT s.chain_id, s.status INTO snap FROM public.recon_snapshots s WHERE s.snapshot_id = NEW.snapshot_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF snap.status <> 'BREAK' THEN
    RAISE EXCEPTION 'ledger: resolution must reference a BREAK snapshot: snapshot % is %',
      NEW.snapshot_id, snap.status USING ERRCODE = 'check_violation';
  END IF;
  SELECT pg_catalog.max(s.snapshot_id) INTO latest
    FROM public.recon_snapshots s WHERE s.chain_id = snap.chain_id AND s.status = 'BREAK';
  IF latest <> NEW.snapshot_id THEN
    RAISE EXCEPTION 'ledger: resolution must reference the latest BREAK: snapshot % is not the latest BREAK for chain % (latest is %)',
      NEW.snapshot_id, snap.chain_id, latest USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER recon_resolutions_target
  BEFORE INSERT ON public.recon_resolutions
  FOR EACH ROW EXECUTE FUNCTION public.assert_resolution_target();

-- 7. MANUAL entries are bounded by the latest checkpoint ----------------------------------------
-- Reconcile compares the ledger as of B = the latest checkpoint's to_block (block_number <= B) and
-- records the max entry_id it could see as the MATCH's ledgerHighWater; settlement_gate treats every
-- MANUAL entry at or below that mark as vouched for. Two ways a MANUAL entry could get under the
-- mark without having been compared are closed here:
--  a. dated beyond B: rejected. (No checkpoint yet: rejected too, nothing could compare it.)
--  b. inserted with an entry_id drawn before, but committed after, the entries a later reconcile
--     saw: the per-chain checkpoint lock (the one assert_checkpoint_contiguous() takes) is taken
--     first and entry_id is re-drawn under it, so a MANUAL entry's id is above every id of a batch
--     whose checkpoint committed before it, and a batch that checkpoints later waits for this
--     transaction to end. Under REPEATABLE READ a stale MAX(to_block) is lower, hence stricter.
-- CHAIN entries are not bounded: the indexer writes a batch's entries before its checkpoint.
CREATE FUNCTION public.assert_manual_entry_bounded() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest bigint;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('arc-dvp ledger checkpoint ' || NEW.chain_id, 0));
  SELECT pg_catalog.max(k.to_block) INTO latest FROM public.indexer_checkpoints k WHERE k.chain_id = NEW.chain_id;
  IF latest IS NULL THEN
    RAISE EXCEPTION 'ledger: manual entry for chain % rejected: no indexer checkpoint yet', NEW.chain_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.block_number > latest THEN
    RAISE EXCEPTION 'ledger: manual entry for chain % at block % is beyond the latest checkpoint block %',
      NEW.chain_id, NEW.block_number, latest USING ERRCODE = 'check_violation';
  END IF;
  NEW.entry_id := pg_catalog.nextval('public.journal_entries_entry_id_seq'::pg_catalog.regclass);
  RETURN NEW;
END $$;

CREATE TRIGGER journal_entries_manual_bounded
  BEFORE INSERT ON public.journal_entries
  FOR EACH ROW WHEN (NEW.source = 'MANUAL') EXECUTE FUNCTION public.assert_manual_entry_bounded();
