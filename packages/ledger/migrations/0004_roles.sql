-- Application role. NOLOGIN: the deployer grants it to a login role (GRANT ledger_app TO <login>).
-- Roles are cluster-wide, so it is created only if absent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_app') THEN
    CREATE ROLE ledger_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO ledger_app;

-- Append-only financial tables and insert-only reference data: read and append, nothing else.
-- (ledger_app owns nothing, so it cannot ALTER ... DISABLE TRIGGER either.)
GRANT SELECT, INSERT ON
  journal_entries, journal_postings, chain_events, settlements, indexer_checkpoints,
  recon_snapshots, recon_resolutions, kyc_events, audit_log,
  chain_config, assets, ledger_accounts
TO ledger_app;

-- audit_chain() draws seq explicitly with nextval(), which needs USAGE on the identity sequence.
GRANT USAGE ON SEQUENCE audit_log_seq_seq TO ledger_app;

GRANT SELECT ON account_balances, settlement_gate, address_freeze_status TO ledger_app;
GRANT EXECUTE ON FUNCTION balances_as_of(bigint, bigint) TO ledger_app;

-- Mutable operational tables (not financial records).
GRANT SELECT, INSERT, UPDATE, DELETE ON siwe_nonces, sync_dispatches TO ledger_app;
