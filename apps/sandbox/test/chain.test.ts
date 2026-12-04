import { describe, expect, it } from 'vitest';
import { bootChain, ChainRevertError, type SandboxChain } from '../src/engine/chain.js';
import { ACCOUNTS } from '../src/engine/accounts.js';
import { loadGenesis } from '../src/engine/genesis.js';

const E6 = 10n ** 6n;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

describe('sandbox chain', () => {
  it('boot replays the deployment', { timeout: 60_000 }, async () => {
    const g = loadGenesis();
    const chain = await bootChain(g);
    for (const a of [...Object.values(g.addresses), MULTICALL3] as const) {
      expect(((await chain.client.getCode({ address: a })) ?? '0x').length).toBeGreaterThan(2);
    }
    expect(await chain.head()).toBe(g.blocks.at(-1)!.number);
  });

  describe('after boot', () => {
    let memo: Promise<SandboxChain> | undefined;
    const get = () => (memo ??= bootChain(loadGenesis()));

    it('KYC, mint and DvP work', { timeout: 60_000 }, async () => {
      const chain = await get();
      const { alice, bob } = ACCOUNTS;
      await chain.registerIdentity(alice.address);
      await chain.registerIdentity(bob.address);
      await chain.mint(alice.address, 1_000_000n * E6);
      await chain.settle({ seller: 'alice', buyer: 'bob', tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 });
      expect(await chain.balanceOf(bob.address)).toBe(1_000n * E6);
      expect(await chain.usdcBalanceOf(alice.address)).toBe(995n * E6);
    });

    it('unverified holder is refused', { timeout: 60_000 }, async () => {
      const chain = await get();
      const err = await chain.mint(ACCOUNTS.carol.address, 1n).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChainRevertError);
      expect((err as ChainRevertError).errorName).toBe('NotVerified');
    });
  });
});
