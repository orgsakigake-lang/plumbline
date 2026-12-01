-- Read models (design spec §7 "Views").
--
-- Name resolution: a VIEW's definition is parsed once, at CREATE VIEW, and stored with the OIDs of
-- the relations and functions it references; a temp table created later with the same name cannot
-- change what a view reads. References are schema-qualified anyway. FUNCTIONS (posting_sign,
-- balances_as_of) re-resolve names at every call, so they also pin
-- `SET search_path = pg_catalog, public, pg_temp` (pg_temp last disables temp-table shadowing).

-- Sign of a posting in its account's balance. The ledger is the issuer's register: holder-side
-- classes are credit-normal (credits - debits), ISSUANCE is debit-normal (debits - credits).
-- Any class not listed yields NULL, so a future class cannot silently take a default sign.
CREATE FUNCTION public.posting_sign(c public.account_class, d public.posting_direction) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN c IN ('HOLDER_AVAILABLE', 'HOLDER_FROZEN', 'SETTLEMENT_CONTRACT', 'EXTERNAL_CASH',
               'EXTERNAL_NATIVE', 'SUSPENSE') THEN CASE d WHEN 'CREDIT' THEN 1 ELSE -1 END
    WHEN c = 'ISSUANCE' THEN CASE d WHEN 'DEBIT' THEN 1 ELSE -1 END
  END
$$;

CREATE VIEW public.account_balances AS
SELECT a.account_id, a.chain_id, a.asset_id, a.class, a.wallet,
       coalesce(pg_catalog.sum(public.posting_sign(a.class, p.direction) * p.amount), 0) AS balance
  FROM public.ledger_accounts a
  LEFT JOIN public.journal_postings p ON p.account_id = a.account_id
 GROUP BY a.account_id;

-- Same shape as account_balances for one chain, counting only entries at block_number <= p_block.
CREATE FUNCTION public.balances_as_of(p_chain_id bigint, p_block bigint)
RETURNS TABLE (account_id bigint, chain_id bigint, asset_id smallint, class public.account_class,
               wallet bytea, balance numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.account_id, a.chain_id, a.asset_id, a.class, a.wallet,
         coalesce(pg_catalog.sum(public.posting_sign(a.class, p.direction) * p.amount), 0)
    FROM public.ledger_accounts a
    LEFT JOIN (public.journal_postings p
               JOIN public.journal_entries e ON e.entry_id = p.entry_id AND e.block_number <= p_block)
           ON p.account_id = a.account_id
   WHERE a.chain_id = p_chain_id
   GROUP BY a.account_id
   ORDER BY a.account_id
$$;

-- One row per configured chain. OPEN iff
--  1. the latest snapshot is MATCH, and
--  2. no BREAK snapshot is newer than the newest snapshot any resolution of that chain references (a
--     resolution covers its snapshot and every earlier BREAK; 0002's assert_resolution_target()
--     guarantees a resolution references the then-latest BREAK of its chain), and
--  3. no MANUAL journal entry of that chain is newer than the ledger high-water mark the latest MATCH
--     recorded (checks->>'ledgerHighWater': the max entry_id of the chain visible to that reconcile, a
--     decimal string). A MATCH without a well-formed mark counts as mark 0, so any MANUAL entry closes
--     the gate until the next reconcile has seen it. CHAIN entries are covered by the next reconcile
--     and the staleness check; a MANUAL entry is an off-chain change the chain cannot explain.
-- The API adds the staleness check against the chain tip.
CREATE VIEW public.settlement_gate AS
SELECT cc.chain_id,
       CASE WHEN latest.status = 'MATCH' AND NOT EXISTS (
              SELECT 1 FROM public.recon_snapshots b
               WHERE b.chain_id = cc.chain_id AND b.status = 'BREAK'
                 AND b.snapshot_id > coalesce((
                       SELECT pg_catalog.max(r.snapshot_id)
                         FROM public.recon_resolutions r
                         JOIN public.recon_snapshots s ON s.snapshot_id = r.snapshot_id
                        WHERE s.chain_id = cc.chain_id), 0))
             AND NOT EXISTS (
              SELECT 1 FROM public.journal_entries e
               WHERE e.chain_id = cc.chain_id AND e.source = 'MANUAL'
                 AND e.entry_id > latest.ledger_high_water)
            THEN 'OPEN' ELSE 'CLOSED' END AS state,
       latest.snapshot_id AS latest_snapshot_id,
       latest.status      AS latest_status
  FROM public.chain_config cc
  LEFT JOIN LATERAL (
       SELECT s.snapshot_id, s.status,
              CASE WHEN pg_catalog.jsonb_typeof(s.checks -> 'ledgerHighWater') = 'string'
                    AND (s.checks ->> 'ledgerHighWater') ~ '^[0-9]{1,18}$'
                   THEN (s.checks ->> 'ledgerHighWater')::bigint ELSE 0 END AS ledger_high_water
         FROM public.recon_snapshots s
        WHERE s.chain_id = cc.chain_id
        ORDER BY s.snapshot_id DESC LIMIT 1) latest ON true;

-- Latest AddressFrozen(address indexed wallet, bool indexed isFrozen, address indexed by) per
-- (chain, wallet), by chain position. Read from the raw topics: topics[2] is the left-padded
-- wallet, topics[3] the bool. A whole-address freeze is a status, not a movement: no postings.
CREATE VIEW public.address_freeze_status AS
SELECT DISTINCT ON (f.chain_id, f.wallet) f.chain_id, f.wallet, f.is_frozen, f.block_number
  FROM (SELECT ce.chain_id,
               substring(ce.topics[2] FROM 13 FOR 20) AS wallet,
               ce.topics[3] <> pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex') AS is_frozen,
               ce.block_number, ce.tx_index, ce.log_index
          FROM public.chain_events ce
         WHERE ce.event_name = 'AddressFrozen') f
 ORDER BY f.chain_id, f.wallet, f.block_number DESC, f.tx_index DESC, f.log_index DESC;
