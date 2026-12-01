import { describe, expect, it } from 'vitest';
import { gateDecision, gateLine } from '../src/gate.js';

const base = { unresolvedBreakId: null, manualEntryAfterMatch: null, head: 120n, maxStalenessBlocks: 100n };

describe('gateDecision', () => {
  it('no snapshot: CLOSED, no reconciliation yet', () => {
    expect(gateDecision({ ...base, latest: null })).toEqual({ open: false, reason: 'no reconciliation yet' });
  });
  it('latest BREAK or ERROR: CLOSED naming id and block', () => {
    expect(gateDecision({ ...base, latest: { snapshotId: 9n, status: 'BREAK', block: 50n } })).toEqual({
      open: false,
      reason: 'latest snapshot is BREAK (id 9, block 50)',
    });
    expect(gateDecision({ ...base, latest: { snapshotId: 10n, status: 'ERROR', block: 51n } })).toEqual({
      open: false,
      reason: 'latest snapshot is ERROR (id 10, block 51)',
    });
  });
  it('latest MATCH but an older BREAK is unresolved: CLOSED', () => {
    expect(gateDecision({ ...base, unresolvedBreakId: 4n, latest: { snapshotId: 5n, status: 'MATCH', block: 60n } })).toEqual({
      open: false,
      reason: 'unresolved BREAK (id 4)',
    });
  });
  it('latest MATCH but a MANUAL entry is newer than its high-water mark: CLOSED naming the entry', () => {
    expect(gateDecision({ ...base, manualEntryAfterMatch: 42n, latest: { snapshotId: 5n, status: 'MATCH', block: 60n } })).toEqual({
      open: false,
      reason: 'ledger changed since last MATCH (manual entry 42)',
    });
  });
  it('an unresolved BREAK is reported before a newer manual entry', () => {
    expect(
      gateDecision({ ...base, unresolvedBreakId: 4n, manualEntryAfterMatch: 42n, latest: { snapshotId: 5n, status: 'MATCH', block: 60n } }),
    ).toEqual({ open: false, reason: 'unresolved BREAK (id 4)' });
  });
  it('stale when head - last MATCH block > limit; exactly the limit is still OPEN', () => {
    expect(gateDecision({ ...base, latest: { snapshotId: 5n, status: 'MATCH', block: 19n } })).toEqual({
      open: false,
      reason: 'stale: last MATCH at block 19, head 120, limit 100 blocks',
    });
    expect(gateDecision({ ...base, latest: { snapshotId: 5n, status: 'MATCH', block: 20n } })).toEqual({ open: true });
  });
  it('prints gate: OPEN or gate: CLOSED — reason', () => {
    expect(gateLine({ open: true })).toBe('gate: OPEN');
    expect(gateLine({ open: false, reason: 'no reconciliation yet' })).toBe('gate: CLOSED — no reconciliation yet');
  });
});
