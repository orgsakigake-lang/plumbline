import { describe, expect, it } from 'vitest';
import {
  atomicDvPSettlementAbi,
  erc20Abi,
  identityRegistryAbi,
  modularComplianceAbi,
  multicall3Abi,
  roleRegistryAbi,
  treasuryTokenAbi,
} from '../src/index.js';

type Item = { type: string; name?: string; inputs?: readonly { name: string }[] };
const events = (abi: readonly Item[]) => abi.filter((i) => i.type === 'event');

describe('generated abis', () => {
  it('TreasuryToken has the ERC-3643 / transfer events', () => {
    const names = events(treasuryTokenAbi).map((e) => e.name);
    for (const n of ['Transfer', 'ForcedTransfer', 'RecoverySuccess', 'TokensFrozen', 'TokensUnfrozen', 'AddressFrozen']) {
      expect(names).toContain(n);
    }
  });
  it('settlement events carry seller, buyer, nonce, by', () => {
    const evs = events(atomicDvPSettlementAbi);
    // The contract's SettlementExecuted has no `by` input; only SettlementCancelled does.
    const required = { SettlementExecuted: ['seller', 'buyer', 'nonce'], SettlementCancelled: ['seller', 'buyer', 'nonce', 'by'] };
    for (const [n, fields] of Object.entries(required)) {
      const ev = evs.find((e) => e.name === n);
      expect(ev, n).toBeDefined();
      const inputs = (ev?.inputs ?? []).map((i) => i.name);
      for (const f of fields) expect(inputs, `${n}.${f}`).toContain(f);
    }
  });
  it('other abis and re-exports are non-empty', () => {
    for (const a of [identityRegistryAbi, roleRegistryAbi, modularComplianceAbi, erc20Abi, multicall3Abi]) {
      expect(a.length).toBeGreaterThan(0);
    }
  });
});
