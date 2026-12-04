import { describe, expect, it } from 'vitest';
import { bootChain, ChainRevertError, GenesisReplayError } from '../src/engine/chain.js';
import { ACCOUNTS } from '../src/engine/accounts.js';
import { loadGenesis } from '../src/engine/genesis.js';

const E6 = 10n ** 6n;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

// Each test boots its own chain (about 1 s), so none depends on another's state or order.
describe('sandbox chain', { timeout: 60_000 }, () => {
  it('boot replays the deployment', async () => {
    const g = loadGenesis();
    const chain = await bootChain(g);
    for (const a of [...Object.values(g.addresses), MULTICALL3] as const) {
      expect(((await chain.client.getCode({ address: a })) ?? '0x').length).toBeGreaterThan(2);
    }
    expect(await chain.head()).toBe(g.blocks.at(-1)!.number);
    for (const b of g.blocks) {
      // tevm needs strictly increasing timestamps, so equal recorded ones are bumped: never earlier than recorded.
      expect((await chain.client.getBlock({ blockNumber: b.number })).timestamp).toBeGreaterThanOrEqual(b.timestamp);
    }
  });

  it('a tampered genesis fails with GenesisReplayError', async () => {
    const g = loadGenesis();
    const tampered = { ...g, blocks: g.blocks.slice(1) };
    await expect(bootChain(tampered)).rejects.toBeInstanceOf(GenesisReplayError);
  });

  it('KYC, mint and DvP work', async () => {
    const chain = await bootChain(loadGenesis());
    const { alice, bob } = ACCOUNTS;
    await chain.registerIdentity(alice.address);
    await chain.registerIdentity(bob.address);
    await chain.mint(alice.address, 1_000_000n * E6);
    await chain.settle({ seller: 'alice', buyer: 'bob', tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 });
    expect(await chain.balanceOf(bob.address)).toBe(1_000n * E6);
    expect(await chain.usdcBalanceOf(alice.address)).toBe(995n * E6);
  });

  it('a settle that reverts in the token names the token error', async () => {
    const chain = await bootChain(loadGenesis());
    const { alice } = ACCOUNTS;
    await chain.registerIdentity(alice.address);
    await chain.mint(alice.address, 1_000n * E6);
    const err = await chain.settle({ seller: 'alice', buyer: 'carol', tokenAmount: E6, usdcAmount: E6 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainRevertError);
    expect((err as ChainRevertError).errorName).toBe('NotVerified');
    expect((err as ChainRevertError).message).toContain(`settle reverted: NotVerified`);
    
  });

  it('unverified holder is refused', async () => {
    const chain = await bootChain(loadGenesis());
    const err = await chain.mint(ACCOUNTS.carol.address, 1n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainRevertError);
    expect((err as ChainRevertError).errorName).toBe('NotVerified');
    expect((err as ChainRevertError).cause).toBeDefined();
  });
});
