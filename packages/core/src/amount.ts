/** Exact-integer amount helpers. No floating point: amounts are bigint, wire form is a decimal string. */

export class InvalidAmountError extends Error {
  override name = 'InvalidAmountError';
}
export class AmountOverflowError extends Error {
  override name = 'AmountOverflowError';
}
export class NonIntegralScaleError extends Error {
  override name = 'NonIntegralScaleError';
}

/** Largest value of a Postgres NUMERIC(38,0). */
export const NUMERIC_38_MAX: bigint = 10n ** 38n - 1n;

/** 2^53 - 1 as a bigint (the largest integer a JS number holds exactly). */
export const MAX_SAFE_INTEGER_BIGINT: bigint = 2n ** 53n - 1n;

const CANONICAL_UINT = /^(0|[1-9]\d*)$/;
const TEN_POW_12 = 10n ** 12n;

/** Parse a canonical non-negative base-10 integer string (no sign, spaces, leading zeros, decimals, exponents). */
export function parseBaseUnits(s: string): bigint {
  if (!CANONICAL_UINT.test(s)) throw new InvalidAmountError('amount must match /^(0|[1-9]\\d*)$/');
  return BigInt(s);
}

export function toDecimalString(v: bigint): string {
  return v.toString(10);
}

export function assertNumeric38(v: bigint): bigint {
  if (v < 0n || v > NUMERIC_38_MAX) throw new AmountOverflowError('amount outside NUMERIC(38,0) range');
  return v;
}

export function scaleUp6to18(v: bigint): bigint {
  return v * TEN_POW_12;
}

export function scaleDown18to6(v: bigint): bigint {
  if (v % TEN_POW_12 !== 0n) throw new NonIntegralScaleError('18-decimal amount is not a whole number of 6-decimal units');
  return v / TEN_POW_12;
}

/**
 * The ONLY place in the codebase where a bigint becomes a number. Range-checked to [0, 2^53 - 1] so the
 * conversion is exact. Used for values that third-party APIs insist on typing as number (e.g. viem chain ids).
 */
export function bigintToSafeNumber(v: bigint): number {
  if (v < 0n || v > MAX_SAFE_INTEGER_BIGINT) throw new AmountOverflowError('value outside [0, 2^53 - 1]');
  // eslint-disable-next-line no-restricted-globals, no-restricted-syntax -- sole audited bigint->number bridge, range-checked above
  return Number(v);
}
