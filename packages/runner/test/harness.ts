/**
 * Integration harness for the runner (reused by the reconciler and break-tooling tests):
 *  - startChain(): an Anvil process on a free port with MockUSDC, the real Deploy.s.sol stack (via
 *    `forge script --broadcast`) and Multicall3, plus viem helpers that act as the role holders.
 *  - freshDb(): a new, migrated PostgreSQL database per test (same pattern as packages/ledger/test).
 *
 * Keys: only Anvil's well-known default test accounts, derived from its public test mnemonic.
 * Account #0 deploys, #1 is the admin Safe stand-in, #2 issuer admin, #3 transfer agent,
 * #4 compliance officer, #5-#9 are holders.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicDvPSettlementAbi, identityRegistryAbi, treasuryTokenAbi, type Config } from '@arc-dvp/core';
import { connect, migrate, type Db } from '@arc-dvp/ledger';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TestClient,
  type TransactionReceipt,
} from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';

const run = promisify(execFile);
const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
export const MULTICALL3: Address = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
export const REASON_CODE: Hex = keccak256(toHex('TEST_FORCED_TRANSFER'));
const COUNTRY = 840;

export const accounts: HDAccount[] = Array.from({ length: 10 }, (_, i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }));
const [deployer, adminSafe, issuer, agent, officer] = accounts as [HDAccount, HDAccount, HDAccount, HDAccount, HDAccount];

// ---- database -------------------------------------------------------------------------------

export const BASE_URL = process.env['TEST_DATABASE_URL'] ?? 'postgres://arc:arc_local_dev@127.0.0.1:5433/arc_treasury';

async function admin(sql: string): Promise<void> {
  const d = connect(BASE_URL, 'pg');
  try {
    await d.query(sql);
  } catch (err) {
    throw new Error(`runner integration tests need PostgreSQL at TEST_DATABASE_URL (${new URL(BASE_URL).host}): ${sql}`, { cause: err });
  } finally {
    await d.end();
  }
}

export interface TestDb {
  db: Db;
  url: string;
  /** Opens an extra, independent pool on the same database (for concurrency tests). */
  other(): Db;
  drop(): Promise<void>;
}

/** Creates a uniquely named, migrated database. */
export async function freshDb(): Promise<TestDb> {
  const name = `runner_test_${randomBytes(6).toString('hex')}`;
  await admin(`CREATE DATABASE ${name}`);
  const u = new URL(BASE_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pools: Db[] = [];
  const open = (): Db => {
    const d = connect(url, 'pg');
    pools.push(d);
    return d;
  };
  const db = open();
  await migrate(db);
  return {
    db,
    url,
    other: open,
    drop: async () => {
      for (const p of pools) await p.end();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

// ---- chain ----------------------------------------------------------------------------------

export interface Deployment {
  token: Address;
  settlement: Address;
  identityRegistry: Address;
  roleRegistry: Address;
  usdc: Address;
  deploymentBlock: bigint;
}

export interface SettleArgs {
  seller: HDAccount;
  buyer: HDAccount;
  tokenAmount: bigint;
  usdcAmount: bigint;
}

export interface TestChain {
  rpcUrl: string;
  chainId: number;
  client: PublicClient;
  test: TestClient;
  addresses: Deployment;
  /** Holder accounts #5-#9 (identities NOT registered: call registerIdentity). */
  holders: HDAccount[];
  cfg(over?: Partial<Config>): Config;
  registerIdentity(wallet: Address): Promise<TransactionReceipt>;
  mint(to: Address, amount: bigint): Promise<TransactionReceipt>;
  transfer(from: HDAccount, to: Address, amount: bigint): Promise<TransactionReceipt>;
  freezePartial(wallet: Address, amount: bigint): Promise<TransactionReceipt>;
  forcedTransfer(from: Address, to: Address, amount: bigint): Promise<TransactionReceipt>;
  /** Mints MockUSDC to the buyer, approves both legs, signs the ticket as both parties and settles as the agent. */
  settle(args: SettleArgs): Promise<TransactionReceipt>;
  mine(n: number): Promise<void>;
  balanceOf(wallet: Address): Promise<bigint>;
  frozenOf(wallet: Address): Promise<bigint>;
  totalSupply(): Promise<bigint>;
  snapshot(): Promise<Hex>;
  revert(id: Hex): Promise<void>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') return reject(new Error('no port'));
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForRpc(client: PublicClient, anvil: ChildProcess): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (anvil.exitCode !== null) throw new Error(`anvil exited with code ${anvil.exitCode}`);
    try {
      await client.getChainId();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('anvil did not become ready');
}

async function artifact(name: string): Promise<{ abi: Abi; bytecode: Hex }> {
  const j = JSON.parse(await readFile(`${CONTRACTS}out/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

function chainOf(rpcUrl: string, chainId: number): Chain {
  return defineChain({
    id: chainId,
    name: 'anvil-test',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

function clientsOf(rpcUrl: string, chainId: number) {
  const chain = chainOf(rpcUrl, chainId);
  const client = createPublicClient({ chain, transport: http(rpcUrl), cacheTime: 0 }) as PublicClient;
  const test = createTestClient({ chain, mode: 'anvil', transport: http(rpcUrl) });
  const wallet = (account: HDAccount) => createWalletClient({ account, chain, transport: http(rpcUrl) });
  const confirm = async (hash: Hex): Promise<TransactionReceipt> => {
    const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 50 });
    if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    return receipt;
  };
  return { client, test, wallet, confirm };
}

/**
 * Deploys Multicall3 (anvil_setCode), MockUSDC and the real Deploy.s.sol stack (`forge script --broadcast`)
 * on a running Anvil node, with the role holders of this harness. Used by startChain() and by the local demo.
 * With `verify: true` (the demo) it then runs the second deployment step, `forge script --sig "verify()"`
 * without --broadcast, and reads the addresses from the verified final record `deployments/<id>.json`
 * instead of the pending file. Both files are removed afterwards.
 */
export async function deployStack(rpcUrl: string, chainId: number, opts: { verify?: boolean } = {}): Promise<Deployment> {
  const { test, wallet, confirm } = clientsOf(rpcUrl, chainId);
  await test.setCode({ address: MULTICALL3, bytecode: (await readFile(new URL('fixtures/multicall3.bytecode.txt', import.meta.url), 'utf8')).trim() as Hex });

  const mock = await artifact('MockUSDC');
  const usdcReceipt = await confirm(await wallet(deployer).deployContract({ abi: mock.abi, bytecode: mock.bytecode }));
  const usdc = getAddress(usdcReceipt.contractAddress!);

  const pk = toHex(deployer.getHdKey().privateKey!);
  await run('forge', ['script', 'script/Deploy.s.sol:Deploy', '--rpc-url', rpcUrl, '--broadcast', '--private-key', pk], {
    cwd: CONTRACTS,
    env: {
      ...process.env,
      EXPECTED_CHAIN_ID: String(chainId),
      ADMIN_SAFE: adminSafe.address,
      ISSUER_ADMIN: issuer.address,
      TRANSFER_AGENT: agent.address,
      COMPLIANCE_OFFICER: officer.address,
      TIMELOCK_DELAY: '1',
      ADMIN_TRANSFER_DELAY: '1',
      USDC_ADDRESS: usdc,
      TOKEN_NAME: 'Test Treasury Bill (unbacked)',
      TOKEN_SYMBOL: 'tTBILL-TEST',
      ALLOWED_COUNTRIES: String(COUNTRY),
      MAX_HOLDERS: '1000',
      MAX_BALANCE: (10n ** 30n).toString(),
    },
    maxBuffer: 64 * 1024 * 1024,
  });
  const pendingPath = `${CONTRACTS}deployments/${chainId}.pending.json`;
  const finalPath = `${CONTRACTS}deployments/${chainId}.json`;
  let pending: Record<string, string | number>;
  try {
    if (opts.verify === true) {
      await run('forge', ['script', 'script/Deploy.s.sol:Deploy', '--sig', 'verify()', '--rpc-url', rpcUrl], {
        cwd: CONTRACTS,
        env: process.env,
        maxBuffer: 64 * 1024 * 1024,
      });
    }
    pending = JSON.parse(await readFile(opts.verify === true ? finalPath : pendingPath, 'utf8')) as Record<string, string | number>;
  } finally {
    await rm(pendingPath, { force: true });
    await rm(finalPath, { force: true });
    await rm(`${CONTRACTS}broadcast/Deploy.s.sol/${chainId}`, { recursive: true, force: true });
  }
  return {
    token: getAddress(String(pending['token'])),
    settlement: getAddress(String(pending['settlement'])),
    identityRegistry: getAddress(String(pending['identityRegistry'])),
    roleRegistry: getAddress(String(pending['roleRegistry'])),
    usdc,
    deploymentBlock: BigInt(pending['deploymentBlock']!),
  };
}

/** Helpers that act as the role holders against an already deployed stack. */
export async function attachChain(rpcUrl: string, chainId: number, addresses: Deployment, stop: () => Promise<void> = async () => {}): Promise<TestChain> {
  const { client, test, wallet, confirm } = clientsOf(rpcUrl, chainId);
  const mock = await artifact('MockUSDC');
  const usdc = addresses.usdc;
  let tradeNonce = 0n;
  const token = { address: addresses.token, abi: treasuryTokenAbi } as const;
  const read = <T>(functionName: string, args: unknown[] = []): Promise<T> =>
    client.readContract({ ...token, functionName, args } as never) as Promise<T>;

  return {
    rpcUrl,
    chainId,
    client,
    test,
    addresses,
    holders: accounts.slice(5),
    cfg: (over = {}) => ({
      chainId,
      rpcUrls: [rpcUrl],
      finalityDepth: 0n,
      startBlock: addresses.deploymentBlock,
      logRangeSize: 1000n,
      maxStalenessBlocks: 100n,
      databaseUrl: '',
      dbDriver: 'pg',
      token: addresses.token,
      settlement: addresses.settlement,
      identityRegistry: addresses.identityRegistry,
      roleRegistry: addresses.roleRegistry,
      usdc,
      nativeTransferLog: null,
      multicall3: MULTICALL3,
      ...over,
    }),
    registerIdentity: async (w) =>
      confirm(
        await wallet(officer).writeContract({
          address: addresses.identityRegistry,
          abi: identityRegistryAbi,
          functionName: 'registerIdentity',
          args: [w, { kycVerified: true, accreditedInvestor: true, country: COUNTRY }],
        }),
      ),
    mint: async (to, amount) => confirm(await wallet(issuer).writeContract({ ...token, functionName: 'mint', args: [to, amount] })),
    transfer: async (from, to, amount) => confirm(await wallet(from).writeContract({ ...token, functionName: 'transfer', args: [to, amount] })),
    freezePartial: async (w, amount) =>
      confirm(await wallet(officer).writeContract({ ...token, functionName: 'freezePartialTokens', args: [w, amount] })),
    forcedTransfer: async (from, to, amount) =>
      confirm(await wallet(agent).writeContract({ ...token, functionName: 'forcedTransfer', args: [from, to, amount, REASON_CODE] })),
    settle: async ({ seller, buyer, tokenAmount, usdcAmount }) => {
      await confirm(await wallet(deployer).writeContract({ address: usdc, abi: mock.abi, functionName: 'mint', args: [buyer.address, usdcAmount] }));
      await confirm(await wallet(seller).writeContract({ ...token, functionName: 'approve', args: [addresses.settlement, tokenAmount] }));
      await confirm(await wallet(buyer).writeContract({ address: usdc, abi: mock.abi, functionName: 'approve', args: [addresses.settlement, usdcAmount] }));
      tradeNonce += 1n;
      const latest = await client.getBlock();
      const trade = { seller: seller.address, buyer: buyer.address, tokenAmount, usdcAmount, nonce: tradeNonce, deadline: latest.timestamp + 3600n };
      const typed = {
        domain: { name: 'ArcTreasuryDvP', version: '1', chainId, verifyingContract: addresses.settlement },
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
      const sellerSig = await seller.signTypedData(typed);
      const buyerSig = await buyer.signTypedData(typed);
      return confirm(
        await wallet(agent).writeContract({
          address: addresses.settlement,
          abi: atomicDvPSettlementAbi,
          functionName: 'settle',
          args: [trade, sellerSig, buyerSig],
        }),
      );
    },
    mine: async (n) => test.mine({ blocks: n }),
    balanceOf: (w) => read<bigint>('balanceOf', [w]),
    frozenOf: (w) => read<bigint>('getFrozenTokens', [w]),
    totalSupply: () => read<bigint>('totalSupply'),
    snapshot: () => test.snapshot(),
    revert: (id) => test.revert({ id }),
    stop,
  };
}

/** Starts Anvil and deploys the stack. Call stop() in teardown. */
export async function startChain(): Promise<TestChain> {
  const port = await freePort();
  // A chain id of our own so the pending deployment file never collides with a developer's.
  const chainId = 3_100_000 + randomInt(0, 99_999);
  const anvil = spawn('anvil', ['--port', String(port), '--chain-id', String(chainId), '--silent'], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const stop = async (): Promise<void> => {
    if (anvil.exitCode === null) {
      const exited = new Promise((r) => anvil.once('exit', r));
      anvil.kill('SIGTERM');
      await exited;
    }
  };
  try {
    await waitForRpc(clientsOf(rpcUrl, chainId).client, anvil);
    return await attachChain(rpcUrl, chainId, await deployStack(rpcUrl, chainId), stop);
  } catch (err) {
    await stop();
    throw err;
  }
}
