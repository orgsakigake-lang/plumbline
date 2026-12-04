import type { Abi, Address, Hex } from 'viem';

export const SANDBOX_CHAIN_ID = 3200001;

export const ADDRESS_KEYS = ['token', 'settlement', 'identityRegistry', 'roleRegistry', 'usdc'] as const;
export type AddressKey = (typeof ADDRESS_KEYS)[number];

/** Shape of src/generated/genesis.json (numbers are decimal strings). Written by scripts/build-sandbox-genesis.ts. */
export interface GenesisFile {
  chainId: typeof SANDBOX_CHAIN_ID;
  multicall3Code: Hex;
  fundedAccounts: Address[];
  blocks: { number: string; timestamp: string; rawTransactions: Hex[] }[];
  addresses: Record<AddressKey, Address>;
  /** keccak256 of each deployed contract's runtime code, keyed like `addresses` (used by the drift check). */
  codeHashes: Record<AddressKey, Hex>;
  deploymentBlock: string;
  mockUsdcAbi: Abi;
}
