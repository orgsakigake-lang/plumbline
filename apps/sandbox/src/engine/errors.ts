// Kept apart from sandbox.ts so the page-side RPC client can rebuild these without bundling the engine.

/** A trade the sandbox refuses before signing anything: a non-positive amount, or more than the seller holds. */
export class TradeInputError extends Error {
  override name = 'TradeInputError';
}
/** A trade refused because the settlement gate is CLOSED; `reason` is the runner's (readGate). */
export class GateClosedError extends Error {
  override name = 'GateClosedError';
  constructor(readonly reason: string) {
    super(`settlement gate CLOSED: ${reason}`);
  }
}
