import { describe, expect, it } from 'vitest';
import { getAddress, isAddress } from 'viem';
import { loadGenesis } from '../src/engine/genesis.js';

describe('genesis.json is well formed', () => {
  const g = loadGenesis();
  it('has the sandbox chain id and checksummed addresses', () => {
    expect(g.chainId).toBe(3200001);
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
