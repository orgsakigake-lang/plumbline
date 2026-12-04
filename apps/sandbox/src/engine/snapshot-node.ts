import { readFile } from 'node:fs/promises';

const SNAPSHOT = new URL('../generated/ledger-snapshot.tar.gz', import.meta.url);

/** Node/Vitest: the migrated ledger written by scripts/build-ledger-snapshot.ts (the package's pretest). */
export async function readSnapshotFile(): Promise<Blob> {
  let bytes: Buffer;
  try {
    bytes = await readFile(SNAPSHOT);
  } catch (e) {
    throw new Error('ledger snapshot missing: run `pnpm -F @arc-dvp/sandbox snapshot`', { cause: e });
  }
  return new Blob([new Uint8Array(bytes)]);
}
