// Amounts on the page: bigint base units in, strings out. No floating point (the lint bans it in src).

export const DECIMALS = 6;
const SCALE = 10n ** BigInt(DECIMALS);

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** 1234567890n -> "1,234.56789" (6 decimals, trailing zeros dropped). */
export function formatAmount(v: bigint): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = group((abs / SCALE).toString(10));
  const frac = (abs % SCALE).toString(10).padStart(DECIMALS, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac === '' ? '' : `.${frac}`}`;
}

/** "1,000.5" -> 1000500000n. null unless the text is a positive amount with at most 6 decimal places. */
export function parseAmount(text: string): bigint | null {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text.trim().replace(/,/g, ''));
  if (m === null) return null;
  const frac = m[2] ?? '';
  if (frac.length > DECIMALS) return null;
  const v = BigInt(m[1]!) * SCALE + BigInt(frac.padEnd(DECIMALS, '0') || '0');
  return v > 0n ? v : null;
}

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export const NAMES = { alice: 'Alice', bob: 'Bob', carol: 'Carol' } as const;
export type Holder = keyof typeof NAMES;
