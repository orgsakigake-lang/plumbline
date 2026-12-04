// Browser stand-in for engine/snapshot-node.ts (which reads the snapshot with node:fs). The worker always
// passes its own loadSnapshot, so this is never called; it only keeps node:fs out of the bundle.
export const readSnapshotFile = (): Promise<Blob> => Promise.reject(new Error('readSnapshotFile: Node only; pass loadSnapshot in the browser'));
