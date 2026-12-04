import { getAddress, isAddress, isHex, type Abi, type Address, type Hex } from 'viem';
import { ADDRESS_KEYS, SANDBOX_CHAIN_ID, type AddressKey, type GenesisFile } from './genesis-types.js';
import raw from '../generated/genesis.json' with { type: 'json' };

/** The validated genesis, with block numbers and timestamps as bigint. */
export interface Genesis extends Omit<GenesisFile, 'blocks' | 'deploymentBlock'> {
  blocks: { number: bigint; timestamp: bigint; rawTransactions: Hex[] }[];
  deploymentBlock: bigint;
}

function fail(what: string): never {
  throw new Error(`genesis.json: invalid ${what}`);
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function big(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^\d+$/.test(v)) fail(what);
  return BigInt(v);
}
function hex(v: unknown, what: string): Hex {
  if (typeof v !== 'string' || !isHex(v) || v.length < 4) fail(what);
  return v;
}
function addr(v: unknown, what: string): Address {
  if (typeof v !== 'string' || !isAddress(v, { strict: false }) || getAddress(v) !== v) fail(`${what} (not a checksummed address)`);
  return v;
}

/** Validates an untrusted parsed JSON value and returns the typed genesis (addresses checksummed). */
export function parseGenesis(input: unknown): Genesis {
  if (!isRecord(input)) fail('document');
  if (input['chainId'] !== SANDBOX_CHAIN_ID) fail('chainId');
  const { blocks, addresses, codeHashes, fundedAccounts, mockUsdcAbi } = input;
  if (!Array.isArray(blocks) || blocks.length === 0) fail('blocks');
  if (!Array.isArray(fundedAccounts)) fail('fundedAccounts');
  if (!isRecord(addresses) || !isRecord(codeHashes)) fail('addresses/codeHashes');
  if (!Array.isArray(mockUsdcAbi)) fail('mockUsdcAbi');
  const pick = <T>(src: Record<string, unknown>, f: (v: unknown, w: string) => T): Record<AddressKey, T> =>
    Object.fromEntries(ADDRESS_KEYS.map((k) => [k, f(src[k], k)])) as Record<AddressKey, T>;
  const parsedBlocks = blocks.map((b: unknown, i) => {
    if (!isRecord(b) || !Array.isArray(b['rawTransactions'])) fail(`blocks[${i}]`);
    return {
      number: big(b['number'], `blocks[${i}].number`),
      timestamp: big(b['timestamp'], `blocks[${i}].timestamp`),
      rawTransactions: b['rawTransactions'].map((t, j) => hex(t, `blocks[${i}].rawTransactions[${j}]`)),
    };
  });
  parsedBlocks.forEach((b, i) => {
    const prev = parsedBlocks[i - 1];
    if (prev !== undefined && b.number <= prev.number) fail('blocks (numbers must be strictly ascending)');
  });
  const deploymentBlock = big(input['deploymentBlock'], 'deploymentBlock');
  if (deploymentBlock > parsedBlocks[parsedBlocks.length - 1]!.number) fail('deploymentBlock (after the last block)');
  return {
    chainId: SANDBOX_CHAIN_ID,
    multicall3Code: hex(input['multicall3Code'], 'multicall3Code'),
    fundedAccounts: fundedAccounts.map((a, i) => addr(a, `fundedAccounts[${i}]`)),
    blocks: parsedBlocks,
    addresses: pick(addresses, addr),
    codeHashes: pick(codeHashes, hex),
    deploymentBlock,
    mockUsdcAbi: mockUsdcAbi as Abi,
  };
}

export function loadGenesis(): Genesis {
  return parseGenesis(raw);
}

export { ADDRESS_KEYS, SANDBOX_CHAIN_ID, type AddressKey, type GenesisFile };
