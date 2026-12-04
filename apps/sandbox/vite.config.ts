import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const FS_SHIM = fileURLToPath(new URL('./src/shims/fs.ts', import.meta.url));
const SNAPSHOT_SHIM = fileURLToPath(new URL('./src/shims/snapshot-node.ts', import.meta.url));

/**
 * Node-only imports the browser bundle must not carry:
 * - `fs` from @tevm/node, imported at the top level for a fork checkpoint the sandbox never configures;
 * - the engine's snapshot-node.ts (node:fs), its Node default; the worker always passes its own loadSnapshot.
 */
function browserShims(): Plugin {
  return {
    name: 'sandbox-browser-shims',
    enforce: 'pre',
    resolveId(source, importer) {
      if (importer === undefined) return null;
      if (source === 'fs' && importer.includes('/@tevm/node/')) return FS_SHIM;
      if (source === './snapshot-node.js' && importer.endsWith('/src/engine/sandbox.ts')) return SNAPSHOT_SHIM;
      return null;
    },
  };
}

// Published at https://<owner>.github.io/plumbline/sandbox/; the build lands in the Pages tree (site/).
export default defineConfig({
  base: '/plumbline/sandbox/',
  plugins: [browserShims()],
  build: {
    outDir: '../../site/sandbox',
    emptyOutDir: true,
    target: 'es2022',
  },
  worker: { format: 'es', plugins: () => [browserShims()] },
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
});
