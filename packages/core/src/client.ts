import { createPublicClient, http, type PublicClient, type Transport } from 'viem';
import { bigintToSafeNumber } from './amount.js';
import type { Config } from './config.js';

export class ChainIdMismatchError extends Error {
  override name = 'ChainIdMismatchError';
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`RPC chain id mismatch: expected ${expected}, got ${actual}`);
  }
}

export class NoWorkingRpcError extends AggregateError {
  override name = 'NoWorkingRpcError';
}

/** Builds a client and verifies eth_chainId once; never returns a client for the wrong chain. */
export async function createVerifiedClient(url: string, chainId: number, transport?: Transport): Promise<PublicClient> {
  const client: PublicClient = createPublicClient({ transport: transport ?? http(url) });
  const actual = bigintToSafeNumber(BigInt(await client.getChainId()));
  if (actual !== chainId) throw new ChainIdMismatchError(chainId, actual);
  return client;
}

export async function firstWorkingClient(
  cfg: Config,
  makeTransport?: (url: string) => Transport,
): Promise<{ client: PublicClient; url: string }> {
  const failures: unknown[] = [];
  for (const url of cfg.rpcUrls) {
    try {
      const client = await createVerifiedClient(url, cfg.chainId, makeTransport?.(url));
      return { client, url };
    } catch (e) {
      failures.push(e);
    }
  }
  const detail = cfg.rpcUrls
    .map((u, i) => `${u}: ${failures[i] instanceof Error ? failures[i].message : String(failures[i])}`)
    .join('; ');
  throw new NoWorkingRpcError(failures, `no working RPC endpoint (${detail})`);
}
