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

/** Scheme + host[:port] only: drops userinfo, path (API keys live there) and query. Safe to log or record. */
export function redactRpcUrl(url: string): string {
  if (!URL.canParse(url)) return '<invalid-url>';
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

export interface RpcFailure {
  endpoint: string;
  reason: string;
}

/** Never carries raw errors or URLs: viem error messages embed the full (keyed) RPC URL. */
export class NoWorkingRpcError extends AggregateError {
  override name = 'NoWorkingRpcError';
  readonly failures: RpcFailure[];
  constructor(failures: RpcFailure[]) {
    super([], `no working RPC endpoint (${failures.map((f, i) => `#${i} ${f.endpoint}: ${f.reason}`).join('; ')})`);
    this.failures = failures;
  }
}

function sanitizedReason(e: unknown): string {
  if (e instanceof ChainIdMismatchError) return `${e.name} expected=${e.expected} actual=${e.actual}`;
  return e instanceof Error ? e.name : 'UnknownError';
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
  throw new NoWorkingRpcError(
    cfg.rpcUrls.map((u, i) => ({ endpoint: redactRpcUrl(u), reason: sanitizedReason(failures[i]) })),
  );
}
