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
  ])('fires on %s in packages/*/src', async (_n, code) => {
    const m = await messages(code, file);
    expect(m.some((x) => x.startsWith('no-restricted-'))).toBe(true);
  });
  it('does not fire outside src', async () => {
    const m = await messages('export const a = (x: bigint) => Number(x);', 'packages/x/test/a.ts');
    expect(m.filter((x) => x.startsWith('no-restricted-'))).toEqual([]);
  });
  it('allows Number.MAX_SAFE_INTEGER-free code', async () => {
    expect(await messages('export const a = 1n;', file)).toEqual([]);
  });
});
