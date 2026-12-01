#!/usr/bin/env node
// `pnpm runner <command>` (root package.json). Runs src/cli.ts through tsx: the workspace packages are
// TypeScript sources with no build step.
import { register } from 'tsx/esm/api';

register();
const { main } = await import('../src/cli.ts');
const code = await main(process.argv.slice(2), process.env, {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exit(code);
