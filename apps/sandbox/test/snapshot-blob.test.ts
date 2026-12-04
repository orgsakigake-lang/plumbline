import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { PGLITE_OPTIONS } from '@arc-dvp/ledger/browser';
import { describe, expect, it } from 'vitest';
import { snapshotBlob } from '../src/worker/snapshot-blob.js';

const SNAPSHOT = new URL('../src/generated/ledger-snapshot.tar.gz', import.meta.url);
const bytes = (b: Buffer) => new Uint8Array(b);

/** PGlite on the given data dir: the schema_migrations rows prove it unpacked the snapshot. */
async function versions(blob: Blob): Promise<string[]> {
  const pg = new PGlite({ ...PGLITE_OPTIONS, loadDataDir: blob });
  try {
    return (await pg.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version);
  } finally {
    await pg.close();
  }
}

describe('snapshotBlob', () => {
  it('types gzip bytes (1f 8b) as gzip and anything else as tar', () => {
    expect(snapshotBlob(new Uint8Array([0x1f, 0x8b, 8, 0])).type).toBe('application/x-gzip');
    expect(snapshotBlob(new Uint8Array([0x70, 0x67, 0x64, 0x61])).type).toBe('application/x-tar');
    expect(snapshotBlob(new Uint8Array([0x1f])).type).toBe('application/x-tar');
    expect(snapshotBlob(new Uint8Array([])).type).toBe('application/x-tar');
  });

  it('PGlite loads the snapshot both as served (gzip) and as inflated by Content-Encoding (tar)', { timeout: 60_000 }, async () => {
    const gz = await readFile(SNAPSHOT);
    const asServed = await versions(snapshotBlob(bytes(gz)));
    expect(asServed.length).toBeGreaterThan(0);
    expect(await versions(snapshotBlob(bytes(gunzipSync(gz))))).toEqual(asServed);
  });
});
