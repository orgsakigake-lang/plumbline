import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAIN, START_BLOCK, chainEntry, checkpoint, freshDb, posting, seed, txHash, wallet, type TestDb } from './helpers.js';

let t: TestDb;
let a: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  t = await freshDb();
  a = await seed(t.db);
});
afterEach(async () => {
  // t is unset when beforeEach failed (e.g. Postgres unreachable): report that error, not this one.
  const current = t as TestDb | undefined;
  t = undefined as unknown as TestDb;
  await current?.drop();
});

const count = async (table: string): Promise<string> =>
  (await t.db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;

describe('balanced entries (deferred constraint trigger)', () => {
  it('balanced entry commits', async () => {
    await t.db.tx(async (c) => {
      const e = await chainEntry(c, { block: 101n });
      await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '100');
      await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '100');
    });
    expect(await count('journal_postings')).toBe('2');
  });

  it('unbalanced entry (DR 100 / CR 99) fails at COMMIT', async () => {
    let beforeCommit = false;
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '100');
        await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '99');
        beforeCommit = true; // every statement succeeded: the check is deferred to COMMIT
      }),
    ).rejects.toThrow(/^ledger: entry \d+ unbalanced for asset 1 \(debits 100, credits 99\)$/);
    expect(beforeCommit).toBe(true);
    expect(await count('journal_entries')).toBe('0');
  });

  it('entry with one posting fails', async () => {
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '100');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ has 1 posting\(s\), needs at least 2$/);
  });

  it('entry with zero postings fails', async () => {
    await expect(t.db.tx(async (c) => void (await chainEntry(c, { block: 101n })))).rejects.toThrow(
      /^ledger: entry \d+ has 0 posting\(s\), needs at least 2$/,
    );
  });

  it('entry balanced in total but not per asset fails (DR 5 TTBILL / CR 5 USDC)', async () => {
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '5');
        await posting(c, e, a.aliceUsdc, a.USDC, 'CREDIT', '5');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ unbalanced for asset \d \(debits (5|0), credits (0|5)\)$/);
  });

  it('SET CONSTRAINTS ALL IMMEDIATE only moves the check earlier, it cannot skip it', async () => {
    // Unbalanced postings, then IMMEDIATE: the pending checks fire at the SET statement itself.
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '100');
        await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '99');
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        throw new Error('SET CONSTRAINTS did not run the check');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ unbalanced for asset 1/);
    // IMMEDIATE first: an entry row with no postings yet fails at the end of its own statement.
    await expect(
      t.db.tx(async (c) => {
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        await chainEntry(c, { block: 102n });
      }),
    ).rejects.toThrow(/^ledger: entry \d+ has 0 posting\(s\), needs at least 2$/);
    // Checked while balanced, then made unbalanced: the new posting queues a fresh check at COMMIT.
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 103n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '100');
        await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '100');
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        await c.query('SET CONSTRAINTS ALL DEFERRED');
        await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '1');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ unbalanced for asset 1 \(debits 100, credits 101\)$/);
    expect(await count('journal_entries')).toBe('0');
  });
});

describe('sealed entries', () => {
  it('posting added to an entry from an earlier transaction fails', async () => {
    const e = await t.db.tx(async (c) => {
      const id = await chainEntry(c, { block: 101n });
      await posting(c, id, a.alice, a.TTBILL, 'DEBIT', '10');
      await posting(c, id, a.bob, a.TTBILL, 'CREDIT', '10');
      return id;
    });
    // A balanced pair, so only the sealed-entry trigger can reject it.
    await expect(
      t.db.tx(async (c) => {
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '1');
        await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '1');
      }),
    ).rejects.toThrow(new RegExp(`^ledger: entry ${e} is sealed: postings must be inserted in the transaction that created it$`));
    expect(await count('journal_postings')).toBe('2');
  });

  it('postings may be added across several statements of the creating transaction', async () => {
    await t.db.tx(async (c) => {
      const e = await chainEntry(c, { block: 101n });
      await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '10');
      await c.query('SELECT 1');
      await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '4');
      await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '6');
    });
    expect(await count('journal_postings')).toBe('3');
  });

  it('an entry inserted inside a SAVEPOINT is treated as sealed (savepoints unsupported: fails closed)', async () => {
    await expect(
      t.db.tx(async (c) => {
        await c.query('SAVEPOINT sp');
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '1');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ is sealed: postings must be inserted in the transaction that created it$/);
    expect(await count('journal_entries')).toBe('0');
  });

  it("posting whose account is on another chain than its entry is rejected", async () => {
    const other = (await t.db.query<{ account_id: string }>(
      `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block)
       VALUES ($1, 1, 'HOLDER_AVAILABLE', $2, 0) RETURNING account_id`,
      [CHAIN + 1n, wallet(0xa11ce)],
    )).rows[0]!.account_id;
    await expect(
      t.db.tx(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '1');
        await posting(c, e, other, a.TTBILL, 'CREDIT', '1');
      }),
    ).rejects.toThrow(
      new RegExp(`^ledger: posting account chain mismatch: entry \\d+ is on chain ${CHAIN}, account ${other} on chain ${CHAIN + 1n}$`),
    );
  });
});

describe('row constraints', () => {
  const oneEntry = (fn: (c: Parameters<Parameters<typeof t.db.tx>[0]>[0], e: string) => Promise<void>) =>
    t.db.tx(async (c) => fn(c, await chainEntry(c, { block: 101n })));

  it.each(['0', '-5'])('amount %s is rejected', async (amount) => {
    await expect(oneEntry((c, e) => posting(c, e, a.alice, a.TTBILL, 'DEBIT', amount))).rejects.toMatchObject({
      code: '23514',
      constraint: 'journal_postings_amount_check',
    });
  });

  it("posting whose asset differs from its account's asset is rejected", async () => {
    await expect(oneEntry((c, e) => posting(c, e, a.alice, a.USDC, 'DEBIT', '5'))).rejects.toMatchObject({
      code: '23503',
      constraint: 'journal_postings_account_id_asset_id_fkey',
    });
  });

  it('duplicate (tx_hash, log_index) is rejected', async () => {
    const first = await t.db.tx(async (c) => {
      const e = await chainEntry(c, { block: 101n });
      await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '1');
      await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '1');
      return (await c.query<{ tx_hash: Buffer }>('SELECT tx_hash FROM journal_entries WHERE entry_id = $1', [e])).rows[0]!
        .tx_hash;
    });
    await expect(
      t.db.query(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, tx_index, log_index, tx_hash, block_hash)
         VALUES ($1, 'CHAIN', 'TRANSFER', 101, 0, 0, $2, $3)`,
        [CHAIN, first, txHash(0xb10c)],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'journal_entries_log_uq' });
  });

  it('MANUAL entry with a tx_hash is rejected', async () => {
    await checkpoint(t.db, START_BLOCK, 101n); // a MANUAL entry may not be dated beyond the latest checkpoint
    await expect(
      t.db.query(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, tx_hash, memo)
         VALUES ($1, 'MANUAL', 'ADJUSTMENT', 101, $2, 'm')`,
        [CHAIN, txHash(1)],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'journal_entries_source_ck' });
  });

  it('CHAIN entry of type ADJUSTMENT is rejected', async () => {
    await expect(t.db.tx((c) => chainEntry(c, { block: 101n, type: 'ADJUSTMENT' }))).rejects.toMatchObject({
      code: '23514',
      constraint: 'journal_entries_source_ck',
    });
  });

  it('a MANUAL ADJUSTMENT with a memo and balanced postings commits', async () => {
    await checkpoint(t.db, START_BLOCK, 101n); // a MANUAL entry may not be dated beyond the latest checkpoint
    await t.db.tx(async (c) => {
      const r = await c.query<{ entry_id: string }>(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo)
         VALUES ($1, 'MANUAL', 'ADJUSTMENT', 101, 'simulate break') RETURNING entry_id`,
        [CHAIN],
      );
      await posting(c, r.rows[0]!.entry_id, a.alice, a.TTBILL, 'DEBIT', '1');
      await posting(c, r.rows[0]!.entry_id, a.bob, a.TTBILL, 'CREDIT', '1');
    });
    expect(await count('journal_entries')).toBe('1');
  });
});

describe('balance views', () => {
  type Row = { account_id: string; class: string; balance: string };

  it('account_balances gives holder 70 and issuance 100 after mint 100, transfer 30 away; balances_as_of an earlier block gives 100', async () => {
    await t.db.tx(async (c) => {
      const mint = await chainEntry(c, { block: 110n, type: 'MINT' });
      await posting(c, mint, a.issuance, a.TTBILL, 'DEBIT', '100');
      await posting(c, mint, a.alice, a.TTBILL, 'CREDIT', '100');
    });
    await t.db.tx(async (c) => {
      const xfer = await chainEntry(c, { block: 120n });
      await posting(c, xfer, a.alice, a.TTBILL, 'DEBIT', '30');
      await posting(c, xfer, a.bob, a.TTBILL, 'CREDIT', '30');
    });
    const now = (await t.db.query<Row>('SELECT account_id, class, balance FROM account_balances')).rows;
    const bal = (rows: Row[], id: string): string | undefined => rows.find((r) => r.account_id === id)?.balance;
    expect(bal(now, a.alice)).toBe('70');
    expect(bal(now, a.bob)).toBe('30');
    expect(bal(now, a.issuance)).toBe('100');
    expect(bal(now, a.aliceUsdc)).toBe('0');

    const at = (await t.db.query<Row>('SELECT account_id, class, balance FROM balances_as_of($1, $2)', [CHAIN, 119n]))
      .rows;
    expect(bal(at, a.alice)).toBe('100');
    expect(bal(at, a.bob)).toBe('0');
    expect(bal(at, a.issuance)).toBe('100');
    expect((await t.db.query<Row>('SELECT * FROM balances_as_of($1, $2)', [CHAIN, 109n])).rows.map((r) => r.balance))
      .toEqual(['0', '0', '0', '0']);
    expect((await t.db.query('SELECT * FROM balances_as_of($1, $2)', [CHAIN + 1n, 999n])).rows).toEqual([]);
  });

  it('account_balances exposes the documented columns', async () => {
    const r = await t.db.query('SELECT * FROM account_balances LIMIT 0');
    const cols = (await t.db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'account_balances' ORDER BY ordinal_position`,
    )).rows.map((x) => x.column_name);
    expect(r.rows).toEqual([]);
    expect(cols).toEqual(['account_id', 'chain_id', 'asset_id', 'class', 'wallet', 'balance']);
  });

  it('address_freeze_status shows the latest AddressFrozen per wallet, ordered by chain position', async () => {
    const sig = txHash(0xf2);
    const topic = (w: Buffer): Buffer => Buffer.concat([Buffer.alloc(12), w]);
    const flag = (on: boolean): Buffer => txHash(on ? 1 : 0);
    const freeze = async (block: bigint, txIndex: number, w: Buffer, on: boolean): Promise<void> => {
      await t.db.query(
        `INSERT INTO chain_events (tx_hash, log_index, chain_id, block_number, tx_index, block_hash, address,
                                   event_name, topics, data, decoded)
         VALUES ($1, 0, $2, $3, $4, $5, $6, 'AddressFrozen', $7, '\\x', '{}')`,
        [txHash(1000 + txIndex + Number(block)), CHAIN, block, txIndex, txHash(0xb10c), wallet(0xa1),
          [sig, topic(w), flag(on), topic(wallet(0xc0))]],
      );
    };
    await freeze(130n, 5, wallet(0xa11ce), true);
    await freeze(130n, 2, wallet(0xa11ce), false); // earlier in the same block
    await freeze(125n, 0, wallet(0xb0b), true);
    await freeze(140n, 0, wallet(0xb0b), false);
    const rows = (await t.db.query<{ wallet: Buffer; is_frozen: boolean; block_number: string }>(
      'SELECT wallet, is_frozen, block_number FROM address_freeze_status ORDER BY wallet',
    )).rows;
    expect(rows).toEqual([
      { wallet: wallet(0xb0b), is_frozen: false, block_number: '140' },
      { wallet: wallet(0xa11ce), is_frozen: true, block_number: '130' },
    ]);
  });
});
