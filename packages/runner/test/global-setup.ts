import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Compiles the contracts once so the harness can read MockUSDC's artifact from contracts/out. */
export default function setup(): void {
  execFileSync('forge', ['build'], { cwd: fileURLToPath(new URL('../../../contracts/', import.meta.url)), stdio: 'inherit' });
}
