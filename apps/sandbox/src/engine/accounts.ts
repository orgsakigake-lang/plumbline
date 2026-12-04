import { mnemonicToAccount, type HDAccount } from 'viem/accounts';

/** Anvil's public test mnemonic: the same keys the runner harness uses. Never use them on a real chain. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';

export const WHO = ['deployer', 'adminSafe', 'issuer', 'agent', 'officer', 'alice', 'bob', 'carol', 'outsider'] as const;
export type Who = (typeof WHO)[number];

export const ACCOUNTS: Record<Who, HDAccount> = Object.fromEntries(
  WHO.map((w, i) => [w, mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i })]),
) as Record<Who, HDAccount>;
