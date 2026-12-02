-- Application role. NOLOGIN: the deployer grants it to a login role (GRANT ledger_app TO <login>).
-- Roles are cluster-wide, so it is created only if absent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ledger_app') THEN
    CREATE ROLE ledger_app NOLOGIN;
  END IF;
END $$;

-- TEMPORARY is deliberately not revoked here: it is held through PUBLIC (a database-level grant
-- that a per-role REVOKE cannot remove, and that managed hosts may not let the deployer change).
-- The invariant functions are instead safe against temp-table shadowing on their own (pinned
-- search_path + schema-qualified references, see 0002/0003).

GRANT USAGE ON SCHEMA public TO ledger_app;

-- Append-only financial tables and insert-only reference data: read and append, nothing else.
-- (ledger_app owns nothing, so it cannot ALTER ... DISABLE TRIGGER either.)
GRANT SELECT, INSERT ON
  public.journal_entries, public.journal_postings, public.chain_events, public.settlements,
  public.indexer_checkpoints, public.recon_snapshots, public.recon_resolutions, public.kyc_events,
  public.audit_log, public.chain_config, public.assets, public.ledger_accounts
TO ledger_app;

-- audit_chain() draws seq explicitly with nextval(), which needs USAGE on the identity sequence.
GRANT USAGE ON SEQUENCE public.audit_log_seq_seq TO ledger_app;
-- assert_manual_entry_bounded() re-draws entry_id the same way.
GRANT USAGE ON SEQUENCE public.journal_entries_entry_id_seq TO ledger_app;

GRANT SELECT ON public.account_balances, public.settlement_gate, public.address_freeze_status TO ledger_app;
GRANT EXECUTE ON FUNCTION public.balances_as_of(bigint, bigint) TO ledger_app;

-- Mutable operational tables (not financial records).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.siwe_nonces, public.sync_dispatches TO ledger_app;
