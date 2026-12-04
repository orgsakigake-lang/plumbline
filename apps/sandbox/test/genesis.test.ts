import { describe, expect, it } from 'vitest';
import { getAddress, isAddress } from 'viem';
import raw from '../src/generated/genesis.json' with { type: 'json' };
import { loadGenesis, parseGenesis } from '../src/engine/genesis.js';

describe('genesis.json is well formed', () => {
  const g = loadGenesis();
  it('has the sandbox chain id and checksummed addresses', () => {
    expect(g.chainId).toBe(3200001);
    const rawAddrs = [...Object.values(raw.addresses), ...raw.fundedAccounts];
    expect(rawAddrs.length).toBe(15);
    for (const a of rawAddrs) {
      expect(getAddress(a)).toBe(a);
    }
    for (const a of [...Object.values(g.addresses), ...g.fundedAccounts]) {
      expect(isAddress(a)).toBe(true);
      expect(getAddress(a)).toBe(a);
    }
    expect(g.fundedAccounts).toHaveLength(10);
  });
  it('has non-empty blocks and a plausible deployment block', () => {
    expect(g.blocks.length).toBeGreaterThan(0);
    const last = g.blocks[g.blocks.length - 1]!;
    expect(g.deploymentBlock).toBeLessThanOrEqual(last.number);
    for (const b of g.blocks) expect(b.rawTransactions.length).toBeGreaterThan(0);
  });
  it('records a code hash per deployed contract and the MockUSDC ABI', () => {
    expect(Object.keys(g.codeHashes).sort()).toEqual(Object.keys(g.addresses).sort());
    const names = g.mockUsdcAbi.flatMap((i) => (i.type === 'function' ? [i.name] : []));
    expect(names).toContain('mint');
    expect(names).toContain('approve');
  });
});

describe('parseGenesis rejects malformed input', () => {
  const good = (): Record<string, any> => structuredClone(raw) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  it('accepts the committed file', () => expect(() => parseGenesis(good())).not.toThrow());
  const bad: [string, (g: Record<string, any>) => void][] = [ // eslint-disable-line @typescript-eslint/no-explicit-any
    ['chain id', (g) => { g['chainId'] = 1; }],
    ['bad address', (g) => { g['addresses'].token = '0x1234'; }],
    ['non-checksummed address', (g) => { g['addresses'].token = g['addresses'].token.toLowerCase(); }],
    ['non-decimal number', (g) => { g['blocks'][0].number = '0x1'; }],
    ['empty blocks', (g) => { g['blocks'] = []; }],
    ['missing codeHashes key', (g) => { delete g['codeHashes'].usdc; }],
    ['non-ascending blocks', (g) => { g['blocks'].push({ ...g['blocks'][0] }); }],
    ['deploymentBlock after last block', (g) => { g['deploymentBlock'] = '999999'; }],
  ];
  for (const [name, mutate] of bad) {
    it(`rejects: ${name}`, () => {
      const g = good();
      mutate(g);
      expect(() => parseGenesis(g)).toThrow(/genesis\.json: invalid/);
    });
  }
});
