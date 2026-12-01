import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url).pathname;

async function messages(code: string, filePath: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [r] = await eslint.lintText(code, { filePath: `${root}${filePath}` });
  return (r?.messages ?? []).map((m) => `${m.ruleId}: ${m.message}`);
}

describe('numeric-ban lint rules', () => {
  const file = 'packages/x/src/a.ts';
  it.each([
    ['Number(x)', 'export const a = (x: bigint) => Number(x);'],
    ['new Number', 'export const a = new Number(1);'],
    ['parseFloat', 'export const a = parseFloat("1");'],
    ['parseInt', 'export const a = parseInt("1", 10);'],
    ['Math.floor', 'export const a = Math.floor(1);'],
    ['Math.max', 'export const a = Math.max;'],
    ['Number.parseInt', 'export const a = Number.parseInt("1");'],
    ['Number.parseFloat', 'export const a = Number.parseFloat("1");'],
    ['globalThis.Number', 'export const a = globalThis.Number;'],
    ['unary +', 'export const a = (x: string) => +x;'],
    ['~~x', 'export const a = (x: bigint) => ~~(x as never);'],
    ['x | 0', 'export const a = (x: bigint) => (x as never) | 0;'],
    ['decimal literal', 'export const a = 1.5;'],
    ['exponent literal', 'export const a = 1e6;'],
    ['leading-dot literal', 'export const a = .5;'],
    ['toFixed', 'export const a = (x: { toFixed(n: number): string }) => x.toFixed(2);'],
  ])('fires on %s in packages/*/src', async (_n, code) => {
    const m = await messages(code, file);
    expect(m.some((x) => x.startsWith('no-restricted-'))).toBe(true);
  });
  it('does not fire outside src', async () => {
    const m = await messages('export const a = (x: bigint) => Number(x);', 'packages/x/test/a.ts');
    expect(m.filter((x) => x.startsWith('no-restricted-'))).toEqual([]);
  });
  it('allows plain bigint, integer and hex literals, strings with dots, and unary minus', async () => {
    const code = 'export const a = [1n, 10, 0xE, 0xe1, "a.b", "1e6", -1n, 2n ** 53n - 1n];';
    expect(await messages(code, file)).toEqual([]);
  });
  it('reports an unused eslint-disable directive', async () => {
    const m = await messages('// eslint-disable-next-line no-restricted-globals\nexport const a = 1n;', file);
    expect(m.length).toBeGreaterThan(0);
  });
});
