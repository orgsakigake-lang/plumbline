/**
 * The ledger snapshot's bytes as PGlite's loadDataDir wants them. A static host may serve the `.tar.gz` with
 * `Content-Encoding: gzip`, so fetch hands back the tar already inflated; the magic bytes say which it is.
 * PGlite gunzips a Blob whose type is application/x-gzip and untars anything else (pglite dist, loadTar).
 */
export function snapshotBlob(bytes: Uint8Array<ArrayBuffer>): Blob {
  const gzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  return new Blob([bytes], { type: gzip ? 'application/x-gzip' : 'application/x-tar' });
}
