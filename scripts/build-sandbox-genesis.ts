/**
 * Records the real Deploy.s.sol deployment on a throwaway Anvil so the in-browser sandbox can replay it.
 *
 *   pnpm sandbox:genesis            writes apps/sandbox/src/generated/genesis.json
 *   pnpm sandbox:genesis --check    records to a temp file and fails if addresses, deploymentBlock or the
 *                                   runtime-code hashes differ from the committed file
 *
 * Needs Anvil and Foundry (contracts/ built). Block layout varies between recordings (forge batches
 * transactions differently), so the raw transactions are never compared.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, type Abi, type Hex } from 'viem';
import { accounts, deployStack, MULTICALL3 } from '../packages/runner/test/harness.js';
import { ADDRESS_KEYS, SANDBOX_CHAIN_ID, type GenesisFile } from '../apps/sandbox/src/engine/genesis-types.js';

const GENESIS_PATH = fileURLToPath(new URL('../apps/sandbox/src/generated/genesis.json', import.meta.url));
const MOCK_USDC_JSON = fileURLToPath(new URL('../contracts/out/MockUSDC.sol/MockUSDC.json', import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

/** Sorted keys at every level, 2-space indent, trailing newline. */
function stable(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sort(x)]))
        : v;
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

async function record(): Promise<GenesisFile> {
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--chain-id', String(SANDBOX_CHAIN_ID), '--silent'], { stdio: 'ignore' });
  const spawnFailed = new Promise<never>((_, reject) => {
    anvil.once('error', (err: NodeJS.ErrnoException) =>
      reject(new Error(err.code === 'ENOENT' ? 'anvil not found on PATH: install Foundry (https://getfoundry.sh)' : `anvil failed to start: ${err.message}`)),
    );
  });
  spawnFailed.catch(() => undefined); // surfaced through the race below
  try {
    return await Promise.race([spawnFailed, recordOn(anvil, rpc)]);
  } finally {
    if (anvil.exitCode === null && anvil.signalCode === null && anvil.pid !== undefined) {
      const exited = new Promise((r) => anvil.once('exit', r));
      anvil.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    }
  }
}

async function recordOn(anvil: ChildProcess, rpc: string): Promise<GenesisFile> {
  {
    const client = createPublicClient({ transport: http(rpc) });
    for (let i = 0; ; i++) {
      try {
        await client.getChainId();
        break;
      } catch (err) {
        if (i > 100 || anvil.exitCode !== null) throw new Error(`anvil did not start: ${String(err)}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const d = await deployStack(rpc, SANDBOX_CHAIN_ID, { verify: true });
    // anvil_setCode (Multicall3) mints no block, so it is recorded as code rather than as a transaction.
    const multicall3Code = await client.getCode({ address: MULTICALL3 });
    if (multicall3Code === undefined) throw new Error('Multicall3 code missing');
    const head = await client.getBlockNumber();
    const blocks: GenesisFile['blocks'] = [];
    for (let n = 1n; n <= head; n++) {
      const block = await client.getBlock({ blockNumber: n });
      const rawTransactions: Hex[] = [];
      for (const hash of block.transactions) {
        rawTransactions.push((await client.request({ method: 'eth_getRawTransactionByHash', params: [hash] } as never)) as Hex);
      }
      blocks.push({ number: n.toString(), timestamp: block.timestamp.toString(), rawTransactions });
    }
    const addresses = { token: d.token, settlement: d.settlement, identityRegistry: d.identityRegistry, roleRegistry: d.roleRegistry, usdc: d.usdc };
    const codeHashes = {} as GenesisFile['codeHashes'];
    for (const k of ADDRESS_KEYS) {
      const code = await client.getCode({ address: addresses[k] });
      if (code === undefined) throw new Error(`no code at ${k} ${addresses[k]}`);
      codeHashes[k] = keccak256(code);
    }
    const mockUsdcAbi = (JSON.parse(await readFile(MOCK_USDC_JSON, 'utf8')) as { abi: Abi }).abi;
    return {
      chainId: SANDBOX_CHAIN_ID,
      multicall3Code,
      fundedAccounts: accounts.map((a) => a.address),
      blocks: blocks.filter((b) => b.rawTransactions.length > 0),
      addresses,
      codeHashes,
      deploymentBlock: d.deploymentBlock.toString(),
      mockUsdcAbi,
    };
  }
}

const stableParts = (g: GenesisFile): string => stable({ addresses: g.addresses, deploymentBlock: g.deploymentBlock, codeHashes: g.codeHashes });

async function main(): Promise<void> {
  const genesis = await record();
  if (!process.argv.includes('--check')) {
    await writeFile(GENESIS_PATH, stable(genesis));
    console.log(`wrote ${GENESIS_PATH} (${genesis.blocks.length} blocks)`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'sandbox-genesis-'));
  try {
    await writeFile(join(dir, 'genesis.json'), stable(genesis));
    const committed = JSON.parse(await readFile(GENESIS_PATH, 'utf8')) as GenesisFile;
    if (stableParts(committed) !== stableParts(genesis)) {
      console.error('Sandbox genesis drift: addresses, deploymentBlock or code hashes differ from the committed genesis.json.');
      console.error(`committed:\n${stableParts(committed)}recorded:\n${stableParts(genesis)}Run \`pnpm sandbox:genesis\` and commit the result.`);
      process.exitCode = 1;
      return;
    }
    console.log('sandbox genesis: no drift');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
