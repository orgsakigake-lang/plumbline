import { describe, expect, it } from 'vitest';
import {
  AmountOverflowError,
  InvalidAmountError,
  NonIntegralScaleError,
  NUMERIC_38_MAX,
  assertNumeric38,
  bigintToSafeNumber,
  parseBaseUnits,
  scaleDown18to6,
  scaleUp6to18,
  toDecimalString,
} from '../src/index.js';

describe('parseBaseUnits', () => {
  it.each(['1.5', '1e6', '-1', ' 1', '1 ', '01', '', '+1', '0x10', '१'])('rejects %j', (s) => {
    expect(() => parseBaseUnits(s)).toThrow(InvalidAmountError);
  });
  it('accepts 0 and a 38-digit string', () => {
    expect(parseBaseUnits('0')).toBe(0n);
    const s = '9'.repeat(38);
    expect(parseBaseUnits(s)).toBe(NUMERIC_38_MAX);
    expect(toDecimalString(parseBaseUnits(s))).toBe(s);
  });
  it('does not lose precision beyond 2^53', () => {
    expect(parseBaseUnits('9007199254740993')).toBe(9007199254740993n);
  });
});

describe('toDecimalString', () => {
  it('prints exact decimal', () => {
    expect(toDecimalString(1234567890123456789012n)).toBe('1234567890123456789012');
  });
});

describe('assertNumeric38', () => {
  it('throws above max and below zero, returns in-range value', () => {
    expect(() => assertNumeric38(10n ** 38n)).toThrow(AmountOverflowError);
    expect(() => assertNumeric38(-1n)).toThrow(AmountOverflowError);
    expect(assertNumeric38(NUMERIC_38_MAX)).toBe(NUMERIC_38_MAX);
    expect(assertNumeric38(0n)).toBe(0n);
  });
});

describe('scaling', () => {
  it('scales 6 -> 18 and back', () => {
    expect(scaleUp6to18(1n)).toBe(10n ** 12n);
    expect(scaleDown18to6(1_000_000_000_000n)).toBe(1n);
    expect(scaleDown18to6(0n)).toBe(0n);
  });
  it('rejects non-integral scale down', () => {
    expect(() => scaleDown18to6(1_000_000_000_001n)).toThrow(NonIntegralScaleError);
  });
});

describe('bigintToSafeNumber', () => {
  it('converts safe values', () => {
    expect(bigintToSafeNumber(0n)).toBe(0);
    expect(bigintToSafeNumber(5042002n)).toBe(5042002);
    expect(bigintToSafeNumber(2n ** 53n - 1n)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('rejects above 2^53-1 and below 0', () => {
    expect(() => bigintToSafeNumber(2n ** 53n)).toThrow(AmountOverflowError);
    expect(() => bigintToSafeNumber(-1n)).toThrow(AmountOverflowError);
  });
});
