import { createMemoryClient, type MemoryClient } from 'tevm';
import { createCommon, tevmDefault } from 'tevm/common';
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  numberToHex,
  BaseError,
  decodeErrorResult,
  ContractFunctionRevertedError,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { atomicDvPSettlementAbi, identityRegistryAbi, treasuryTokenAbi } from '@arc-dvp/core';
import { ACCOUNTS, type Who } from './accounts.js';
import { SANDBOX_CHAIN_ID, type Genesis } from './genesis.js';

const MULTICALL3: Address = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
const COUNTRY = 840;

export class GenesisReplayError extends Error {
  override name = 'GenesisReplayError';
  constructor(
    readonly expected: bigint,
    readonly actual: bigint,
    detail?: string,
    options?: { cause?: unknown },
  ) {
    super(detail ?? `genesis replay: expected block ${expected}, chain is at ${actual}`, options);
  }
}

export class ChainRevertError extends Error {
  override name = 'ChainRevertError' as const;
  constructor(
    readonly errorName: string | null,
    readonly txHash: Hex,
    message?: string,
    options?: { cause?: unknown },
  ) {
    super(message ?? `transaction reverted${errorName ? `: ${errorName}` : ''}`, options);
  }
}

const sandboxChain = defineChain({
  id: SANDBOX_CHAIN_ID,
  name: 'Plumbline sandbox',
  nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: ['http://sandbox.invalid'] } }, // never fetched: the transport is in-memory
});

interface RpcLog {
  blockNumber: Hex;
  logIndex: Hex;
}

/**
 * viem transport over a tevm client. tevm's eth_getLogs accepts a single address; JSON-RPC allows a list.
 * Split, then merge in chain order. Every other method passes straight through.
 */
export function sandboxTransport(tevm: MemoryClient) {
  const request = async (args: { method: string; params?: unknown }): Promise<unknown> => {
    const f = args.method === 'eth_getLogs' ? (args.params as Record<string, unknown>[] | undefined)?.[0] : undefined;
    if (f && Array.isArray(f['address'])) {
      const parts = await Promise.all(
        (f['address'] as string[]).map(
          (address) => tevm.request({ method: 'eth_getLogs', params: [{ ...f, address }] } as never) as Promise<RpcLog[]>,
        ),
      );
      return parts.flat().sort((a, b) => {
        const [ba, bb] = [BigInt(a.blockNumber), BigInt(b.blockNumber)];
        if (ba !== bb) return ba < bb ? -1 : 1;
        const [la, lb] = [BigInt(a.logIndex), BigInt(b.logIndex)];
        return la === lb ? 0 : la < lb ? -1 : 1;
      });
    }
    return tevm.request(args as never);
  };
  return custom({ request } as never);
}

export interface SandboxChain {
  client: PublicClient;
  registerIdentity(w: Address): Promise<Hex>;
  mint(to: Address, amount: bigint): Promise<Hex>;
  settle(a: { seller: Who; buyer: Who; tokenAmount: bigint; usdcAmount: bigint }): Promise<Hex>;
  mine(n: number): Promise<void>;
  balanceOf(w: Address): Promise<bigint>;
  usdcBalanceOf(w: Address): Promise<bigint>;
  head(): Promise<bigint>;
}

/** Boots an in-memory EVM and replays the recorded deployment, block by block. */
export async function bootChain(g: Genesis): Promise<SandboxChain> {
  const tevm = createMemoryClient({
    common: createCommon({ ...tevmDefault, id: SANDBOX_CHAIN_ID, loggingLevel: 'warn' }),
    miningConfig: { type: 'manual' },
  });
  await tevm.tevmReady();
  for (const address of g.fundedAccounts) await tevm.tevmSetAccount({ address, balance: 10n ** 24n });
  await tevm.tevmSetAccount({ address: MULTICALL3, deployedBytecode: g.multicall3Code });
  for (const b of g.blocks) {
    const hashes: Hex[] = [];
    for (const raw of b.rawTransactions) {
      try {
        hashes.push((await tevm.request({ method: 'eth_sendRawTransaction', params: [raw] } as never)) as Hex);
      } catch (e) {
        throw new GenesisReplayError(b.number, await tevm.getBlockNumber(), `genesis replay: block ${b.number} transaction was rejected`, { cause: e });
      }
    }
    // Recorded timestamps repeat within a run (Anvil), but tevm needs strictly increasing ones and bumps by one.
    // So a replayed block's timestamp is the recorded one or slightly later, never earlier.
    await tevm.request({ method: 'anvil_setNextBlockTimestamp', params: [numberToHex(b.timestamp)] } as never);
    try {
      await tevm.tevmMine({ blockCount: 1 });
    } catch (e) {
      throw new GenesisReplayError(b.number, await tevm.getBlockNumber(), `genesis replay: mining block ${b.number} failed`, { cause: e });
    }
    const actual = await tevm.getBlockNumber();
    if (actual !== b.number) throw new GenesisReplayError(b.number, actual);
    for (const h of hashes) {
      const rc = await tevm.getTransactionReceipt({ hash: h });
      if (rc.status !== 'success') throw new GenesisReplayError(b.number, actual, `tx ${h} in block ${b.number} did not succeed`);
    }
  }

  const transport = sandboxTransport(tevm);
  const client = createPublicClient({ chain: sandboxChain, transport, cacheTime: 0 }) as PublicClient;
  const { token, settlement, identityRegistry, usdc } = g.addresses;
  const mine = async (n: number) => {
    await tevm.tevmMine({ blockCount: n });
  };

  // Every error any sandbox contract can raise, to name a revert that bubbled up through another contract.
  const errorAbi: Abi = [...treasuryTokenAbi, ...identityRegistryAbi, ...atomicDvPSettlementAbi, ...g.mockUsdcAbi].filter((x) => x.type === 'error') as Abi;

  // Next nonce per account, so several unmined transactions from one account queue in order.
  const nextNonce = new Map<Address, number>();

  async function send(who: Who, call: { address: Address; abi: Abi; functionName: string; args: unknown[] }, opts: { mine?: boolean } = {}): Promise<Hex> {
    const account = ACCOUNTS[who];
    const req = { account, ...call } as never;
    try {
      await client.simulateContract(req);
    } catch (e) {
      // Only a contract revert becomes ChainRevertError; RPC, transport and encoding errors pass through untouched.
      const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      if (!(reverted instanceof ContractFunctionRevertedError)) throw e;
      // viem decodes only against the call's own ABI; a revert bubbled from another contract (the token's
      // NotVerified out of settle's transferFrom) needs the errors of every contract in the sandbox.
      let name = reverted.data?.errorName ?? null;
      if (name === null && reverted.raw !== undefined && reverted.raw !== '0x') {
        try {
          name = decodeErrorResult({ abi: errorAbi, data: reverted.raw }).errorName;
        } catch {
          // unknown selector: leave the name null
        }
      }
      throw new ChainRevertError(name, '0x', `${call.functionName} reverted${name ? `: ${name}` : ''}`, { cause: e });
    }
    const estimate = await client.estimateContractGas(req);
    const pending = await client.getTransactionCount({ address: account.address, blockTag: 'pending' });
    const queued = nextNonce.get(account.address) ?? 0;
    const nonce = pending > queued ? pending : queued;
    const wallet = createWalletClient({ account, chain: sandboxChain, transport });
    const hash = await wallet.writeContract({ ...call, nonce, gas: (estimate * 3n) / 2n } as never);
    nextNonce.set(account.address, nonce + 1); // only after the send succeeded: a failed send leaves no gap
    if (opts.mine === false) return hash;
    await mine(1);
    const rc = await client.getTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new ChainRevertError(null, hash, `${call.functionName} reverted on-chain (tx ${hash})`);
    return hash;
  }

  let tradeNonce = 0n;
  const read = <T>(address: Address, abi: Abi, functionName: string, args: unknown[]) =>
    client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

  return {
    client,
    registerIdentity: (w) =>
      send('officer', {
        address: identityRegistry,
        abi: identityRegistryAbi as Abi,
        functionName: 'registerIdentity',
        args: [w, { kycVerified: true, accreditedInvestor: true, country: COUNTRY }],
      }),
    mint: (to, amount) => send('issuer', { address: token, abi: treasuryTokenAbi as Abi, functionName: 'mint', args: [to, amount] }),
    async settle({ seller, buyer, tokenAmount, usdcAmount }) {
      const s = ACCOUNTS[seller];
      const b = ACCOUNTS[buyer];
      // Three funding writes share one block; then the settlement itself.
      await send('deployer', { address: usdc, abi: g.mockUsdcAbi, functionName: 'mint', args: [b.address, usdcAmount] }, { mine: false });
      await send(seller, { address: token, abi: treasuryTokenAbi as Abi, functionName: 'approve', args: [settlement, tokenAmount] }, { mine: false });
      await send(buyer, { address: usdc, abi: g.mockUsdcAbi, functionName: 'approve', args: [settlement, usdcAmount] }, { mine: false });
      await mine(1);
      tradeNonce++;
      const latest = await client.getBlock();
      const trade = { seller: s.address, buyer: b.address, tokenAmount, usdcAmount, nonce: tradeNonce, deadline: latest.timestamp + 3600n };
      const typed = {
        domain: { name: 'ArcTreasuryDvP', version: '1', chainId: SANDBOX_CHAIN_ID, verifyingContract: settlement },
        types: {
          Trade: [
            { name: 'seller', type: 'address' },
            { name: 'buyer', type: 'address' },
            { name: 'tokenAmount', type: 'uint256' },
            { name: 'usdcAmount', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint64' },
          ],
        },
        primaryType: 'Trade',
        message: trade,
      } as const;
      return send('agent', {
        address: settlement,
        abi: atomicDvPSettlementAbi as Abi,
        functionName: 'settle',
        args: [trade, await s.signTypedData(typed), await b.signTypedData(typed)],
      });
    },
    mine,
    balanceOf: (w) => read<bigint>(token, treasuryTokenAbi as Abi, 'balanceOf', [w]),
    usdcBalanceOf: (w) => read<bigint>(usdc, g.mockUsdcAbi, 'balanceOf', [w]),
    head: () => tevm.getBlockNumber(),
  };
}
