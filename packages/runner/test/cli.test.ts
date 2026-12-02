import { ConfigError } from '@arc-dvp/core';
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ChainLockedError,
  InvalidSignatureError,
  MainnetRefusedError,
  NoCheckpointError,
  NotAuthorizedError,
  NothingToResolveError,
  StaleSnapshotError,
  UnknownHolderError,
} from '../src/break.js';
import { EXIT, errorExitCode, exitCodeFor, parseCli, sanitizeError, UsageError } from '../src/cli.js';

const HOLDER = '0x5000000000000000000000000000000000000005';
const SIG = `0x${'ab'.repeat(65)}`;

describe('parseCli', () => {
  it.each(['sync', 'reconcile', 'run', 'gate', 'status'] as const)('%s takes no options', (name) => {
    expect(parseCli([name])).toEqual({ name });
    expect(() => parseCli([name, '--holder', HOLDER])).toThrow(UsageError);
    expect(() => parseCli([name, 'extra'])).toThrow(UsageError);
  });

  it('help, --help and no command print usage', () => {
    expect(parseCli([])).toEqual({ name: 'help' });
    expect(parseCli(['help'])).toEqual({ name: 'help' });
    expect(parseCli(['--help'])).toEqual({ name: 'help' });
    expect(parseCli(['run', '--help'])).toEqual({ name: 'help' });
  });

  it('rejects an unknown command', () => {
    expect(() => parseCli(['nope'])).toThrow(UsageError);
  });

  it('simulate-break: --holder required and checksummed, --amount defaults to 1 base unit, mainnet flag off by default', () => {
    expect(parseCli(['simulate-break', '--holder', HOLDER])).toEqual({
      name: 'simulate-break',
      holder: getAddress(HOLDER),
      amount: 1n,
      allowMainnet: false,
    });
    expect(parseCli(['simulate-break', '--holder', HOLDER, '--amount', '250', '--i-understand-this-is-mainnet'])).toEqual({
      name: 'simulate-break',
      holder: getAddress(HOLDER),
      amount: 250n,
      allowMainnet: true,
    });
    expect(() => parseCli(['simulate-break'])).toThrow(UsageError);
    expect(() => parseCli(['simulate-break', '--holder', '0x1234'])).toThrow(UsageError);
    for (const bad of ['0', '-1', '1.5', '1e3', '01', ' 1', 'abc', (10n ** 38n).toString()]) {
      expect(() => parseCli(['simulate-break', '--holder', HOLDER, '--amount', bad])).toThrow(UsageError);
    }
  });

  it('resolve-break: --snapshot and --note required, exactly one of --print-typed-data / --signature', () => {
    expect(parseCli(['resolve-break', '--snapshot', '7', '--note', 'reversed test adjustment', '--print-typed-data'])).toEqual({
      name: 'resolve-break',
      snapshotId: 7n,
      note: 'reversed test adjustment',
      action: { kind: 'print' },
    });
    expect(parseCli(['resolve-break', '--snapshot', '7', '--note', 'n', '--signature', SIG])).toEqual({
      name: 'resolve-break',
      snapshotId: 7n,
      note: 'n',
      action: { kind: 'submit', signature: SIG },
    });
    expect(() => parseCli(['resolve-break', '--note', 'n', '--print-typed-data'])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', '7', '--print-typed-data'])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', '7', '--note', '', '--print-typed-data'])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', '7', '--note', 'n'])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', '7', '--note', 'n', '--print-typed-data', '--signature', SIG])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', 'x', '--note', 'n', '--print-typed-data'])).toThrow(UsageError);
    expect(() => parseCli(['resolve-break', '--snapshot', '7', '--note', 'n', '--signature', '0x1234'])).toThrow(UsageError);
  });
});

describe('exit codes', () => {
  it('maps reconcile outcomes: MATCH 0, BREAK 2, ERROR 3, lock held 4, no checkpoint 3', () => {
    expect(EXIT).toEqual({ OK: 0, USAGE: 1, BREAK: 2, ERROR: 3, LOCKED: 4 });
    expect(exitCodeFor({ snapshotId: 1n, status: 'MATCH', block: 1n, warnings: [] })).toBe(0);
    expect(exitCodeFor({ snapshotId: 1n, status: 'BREAK', block: 1n, warnings: [] })).toBe(2);
    expect(exitCodeFor({ snapshotId: 1n, status: 'ERROR', block: 1n, warnings: [] })).toBe(3);
    expect(exitCodeFor({ skipped: 'LOCKED' })).toBe(4);
    expect(exitCodeFor({ skipped: 'NO_CHECKPOINT' })).toBe(3);
  });

  it('maps thrown errors: lock held 4, usage/config/refusals/unexpected 1', () => {
    expect(errorExitCode(new ChainLockedError(5))).toBe(4);
    for (const e of [
      new UsageError('x'),
      new ConfigError('x'),
      new NoCheckpointError('x'),
      new UnknownHolderError('x'),
      new MainnetRefusedError('x'),
      new NothingToResolveError('x'),
      new StaleSnapshotError('x'),
      new NotAuthorizedError('x'),
      new InvalidSignatureError('x'),
      new Error('boom'),
    ]) {
      expect(errorExitCode(e)).toBe(1);
    }
  });
});

describe('sanitizeError', () => {
  const secrets = ['postgres://arc:hunter2@db.example:5432/x', 'https://rpc.example/v2/KEY123'];
  it('keeps our own messages, drops foreign ones to name + code, and scrubs secrets', () => {
    expect(sanitizeError(new StaleSnapshotError('snapshot 3 is not the latest (latest is 5)'), secrets)).toBe(
      'StaleSnapshotError: snapshot 3 is not the latest (latest is 5)',
    );
    const foreign = Object.assign(new Error('connect to postgres://arc:hunter2@db.example:5432/x failed'), { code: 'ECONNREFUSED' });
    expect(sanitizeError(foreign, secrets)).toBe('Error code=ECONNREFUSED');
    const viemish = new Error('HTTP request failed. URL: https://rpc.example/v2/KEY123');
    viemish.name = 'HttpRequestError';
    expect(sanitizeError(viemish, secrets)).toBe('HttpRequestError');
    const own = new NoCheckpointError('see https://rpc.example/v2/KEY123 and postgres://arc:hunter2@db.example:5432/x');
    const out = sanitizeError(own, secrets);
    expect(out).not.toContain('KEY123');
    expect(out).not.toContain('hunter2');
    expect(sanitizeError('a string', secrets)).toBe('UnknownError');
  });

  it("lets a Postgres error whose message starts with 'ledger: ' through verbatim (the triggers' own stable text)", () => {
    const pgErr = Object.assign(new Error('ledger: entry 7 is sealed: postings must be inserted in the transaction that created it'), {
      code: '23514',
    });
    pgErr.name = 'error'; // node-postgres DatabaseError
    expect(sanitizeError(pgErr, secrets)).toBe(
      'error code=23514: ledger: entry 7 is sealed: postings must be inserted in the transaction that created it',
    );
  });

  it("does not pass through a 'ledger: ' message that is not a Postgres error, and still scrubs secrets", () => {
    const notPg = Object.assign(new Error('ledger: https://rpc.example/v2/KEY123'), { code: 'ECONNREFUSED' });
    expect(sanitizeError(notPg, secrets)).toBe('Error code=ECONNREFUSED');
    const pgWithSecret = Object.assign(new Error('ledger: see postgres://arc:hunter2@db.example:5432/x'), { code: 'P0001' });
    expect(sanitizeError(pgWithSecret, secrets)).toBe('Error code=P0001: ledger: see <redacted>');
  });
});
