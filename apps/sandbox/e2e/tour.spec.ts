import { expect, test, type Page } from '@playwright/test';

/** Anvil test key #8, the sandbox's outsider (accounts.ts). */
const OUTSIDER = '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f';
/** Each sandbox action takes 1–5 s; a check can take longer on a loaded machine. */
const ACTION = { timeout: 60_000 };

async function boot(page: Page): Promise<number> {
  await page.goto('./');
  const t0 = Date.now();
  await page.getByRole('button', { name: 'Start the sandbox' }).click();
  await expect(page.getByTestId('boot-status')).toHaveText(/ready/i, { timeout: 120_000 });
  const ms = Date.now() - t0;
  console.log(`sandbox cold boot: ${ms} ms`);
  return ms;
}

/** Clicks a tour step's button, then waits until the action has finished (the buttons come back). */
async function step(page: Page, name: string) {
  const tour = page.getByRole('region', { name: 'Tour' });
  const button = tour.getByRole('button', { name, exact: true });
  await expect(button).toBeEnabled(ACTION);
  await button.click();
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false', ACTION);
}

const gateState = (page: Page) => page.getByTestId('gate-state');
const gateReason = (page: Page) => page.getByTestId('gate-reason');
const log = (page: Page) => page.getByTestId('log');
const balanceRow = (page: Page, who: string) => page.getByTestId('balances').getByRole('row').filter({ has: page.getByRole('rowheader', { name: who }) });

test('full tour', async ({ page }) => {
  await boot(page);
  await expect(page).toHaveTitle(/sandbox/i);

  await step(page, 'Compliance officer · Register Alice and Bob');
  await step(page, 'Issuer · Mint 1,000,000 tTBILL to Alice');

  await step(page, 'Settlement agent · Try a trade');
  await expect(gateState(page)).toHaveText('CLOSED');
  await expect(gateReason(page)).toContainText('no reconciliation yet');
  await expect(log(page)).toContainText('settlement gate CLOSED: no reconciliation yet');

  await step(page, 'Operator · Run the first check');
  await expect(gateState(page)).toHaveText('OPEN');

  await step(page, 'Settlement agent · Alice sells 1,000 tTBILL to Bob for 995 USDC');
  await expect(log(page)).toContainText('settled atomically');

  await step(page, 'Operator · Check the trade');
  await expect(gateState(page)).toHaveText('OPEN');

  await step(page, 'Operator · Break the books');
  await expect(gateState(page)).toHaveText('CLOSED');
  await expect(gateReason(page)).toContainText('ledger changed since last MATCH');

  await step(page, 'Operator · Check the broken books');
  await expect(gateState(page)).toHaveText('CLOSED');
  await expect(gateReason(page)).toContainText('latest snapshot is BREAK');
  await expect(balanceRow(page, 'Alice')).toHaveClass(/mismatch/);
  await expect(balanceRow(page, 'Alice')).toContainText('differs by 1');
  await expect(balanceRow(page, 'Bob')).not.toHaveClass(/mismatch/);
  // The BREAK's diff names Alice and reads in tTBILL, as the balance table does.
  const breakRow = page.getByTestId('snapshots').getByRole('row').filter({ hasText: 'BREAK' }).first();
  await expect(breakRow).toContainText('Alice balance: chain 999,000, ledger 998,999.999999');
  await expect(page.getByTestId('journal').locator('.sb-entry').first()).toContainText('SUSPENSE 0.000001 tTBILL');

  if (process.env.SCREENSHOTS) {
    const dir = process.env.SCREENSHOTS;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: `${dir}/task-7-wide.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${dir}/task-7-narrow.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await step(page, 'Outsider · Sign the resolution');
  await expect(log(page)).toContainText(OUTSIDER);
  await expect(log(page)).toContainText('does not hold ISSUER_ADMIN_ROLE');
  await expect(gateState(page)).toHaveText('CLOSED');

  await step(page, 'Issuer · Sign the resolution');
  await expect(log(page)).toContainText('reversing entry');
  await expect(gateState(page)).toHaveText('CLOSED');

  await step(page, 'Operator · Check after the reversal');
  await expect(gateState(page)).toHaveText('OPEN');
  await expect(balanceRow(page, 'Alice')).not.toHaveClass(/mismatch/);

  // Every tour step is marked done.
  await expect(page.getByRole('region', { name: 'Tour' }).locator('li[data-done="true"]')).toHaveCount(11);
});

test('boot failure shows fallback', async ({ page }) => {
  await page.addInitScript(() => {
    delete (globalThis as { WebAssembly?: unknown }).WebAssembly;
  });
  await page.goto('./');
  await page.getByRole('button', { name: 'Start the sandbox' }).click();
  const fallback = page.getByTestId('fallback');
  await expect(fallback).toContainText("This browser can't run the sandbox");
  await expect(fallback.locator('a[href="../#gate"]')).toBeVisible();
  await expect(page.getByTestId('app')).toHaveCount(0);
});

test('trade form validation', async ({ page }) => {
  await boot(page);
  const form = page.getByRole('form', { name: 'Trade' });
  const lines = page.getByTestId('log').locator('.line');
  const before = await lines.count();
  for (const bad of ['0', '1.0000001']) {
    await form.getByLabel('tTBILL amount').fill(bad);
    await form.getByRole('button', { name: 'Settlement agent · Settle the trade' }).click();
    await expect(form.getByRole('alert')).toContainText('more than zero, with at most 6 decimal places');
    await expect(lines).toHaveCount(before);
  }
  await form.getByLabel('tTBILL amount').fill('1');
  await form.getByLabel('USDC amount').fill('1.0000001');
  await form.getByRole('button', { name: 'Settlement agent · Settle the trade' }).click();
  await expect(form.getByRole('alert')).toContainText('USDC amount');
  await expect(lines).toHaveCount(before);
});

test('extra actions: tamper, Carol, time, reset', async ({ page }) => {
  await boot(page);
  const action = async (name: string) => {
    await page.getByRole('region', { name: 'Actions' }).getByRole('button', { name, exact: true }).click();
    await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false', ACTION);
  };
  await step(page, 'Compliance officer · Register Alice and Bob');
  await step(page, 'Issuer · Mint 1,000,000 tTBILL to Alice');
  await action('Operator · Run a check');
  await expect(gateState(page)).toHaveText('OPEN');

  await action('Database user · Try to tamper');
  await expect(log(page)).toContainText('journal_postings is append-only: UPDATE rejected');

  await action('Settlement agent · Trade with Carol');
  await expect(log(page)).toContainText('refused by the chain');
  await expect(log(page)).toContainText('NotVerified');

  await action('Time · Let 101 blocks pass'); // maxStalenessBlocks (100) + 1, from the engine's config
  await expect(gateState(page)).toHaveText('CLOSED');
  await expect(gateReason(page)).toContainText('stale: last MATCH at block');
  await expect(gateReason(page)).toContainText('Run a check to reopen it.');
  await expect(log(page)).toContainText('Run a check to reopen the gate.');

  await action('Sandbox · Reset');
  await expect(gateReason(page)).toContainText('no reconciliation yet');
  await expect(balanceRow(page, 'Alice').locator('td').nth(1)).toHaveText('0');
  await expect(page.getByRole('region', { name: 'Tour' }).locator('li[data-done="true"]')).toHaveCount(0);
});
