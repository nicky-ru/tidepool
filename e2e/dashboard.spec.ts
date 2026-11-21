import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

test('onboarding initializes six simulated chains and preserves clear simulation labeling', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Simulation scenario').selectOption('onboarding');
  await page.getByRole('button', { name: 'Use simulated merchant' }).click();
  await expect(page.getByText('0 of 6 ready')).toBeVisible();
  for (let i = 0; i < 6; i++)
    await page
      .getByRole('button', { name: 'Create vault', exact: true })
      .first()
      .click();
  await expect(page.getByText('6 of 6 ready')).toBeVisible();
  await expect(
    page.getByText('Simulated treasury', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('No live transactions', { exact: false }),
  ).toBeVisible();
});

test('policy validation, independent acceptance, reconciliation and resume', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Use simulated merchant' }).click();
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await expect(
    page.getByLabel('Gross lot (USDC)', { exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Pause sweep', exact: true }).click();
  await page
    .getByRole('button', { name: 'Export & history', exact: true })
    .click();
  const paused = JSON.parse(
    await page
      .getByLabel('Payment configuration', { exact: true })
      .inputValue(),
  ) as { accepts: unknown[] };
  expect(paused.accepts).toHaveLength(6);
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await page.getByLabel('Gross lot (USDC)', { exact: true }).fill('10.0000001');
  await page
    .getByRole('button', { name: 'Save policy & require reconciliation' })
    .click();
  await expect(page.getByRole('alert')).toContainText('Invalid USDC');
  await page.getByLabel('Gross lot (USDC)', { exact: true }).fill('10.000000');
  await page
    .getByLabel('Sweep threshold (USDC)', { exact: true })
    .fill('20.000000');
  await page
    .getByLabel('Accept payments on Unichain Sepolia', { exact: true })
    .uncheck();
  await expect(
    page.getByLabel('Enable Sweep on Unichain Sepolia', { exact: true }),
  ).toBeChecked();
  await page
    .getByRole('button', { name: 'Save policy & require reconciliation' })
    .click();
  await expect(page.getByText('Revision 2', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Resume sweep', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Recovery', exact: true }).click();
  for (const name of [
    'Base Sepolia',
    'Ethereum Sepolia',
    'Unichain Sepolia',
    'Simulation 10',
    'Simulation 2',
    'Simulation 42161',
  ])
    await page
      .getByRole('button', { name: `Reconcile ${name}`, exact: true })
      .click();
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await page.getByRole('button', { name: 'Resume sweep', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Pause sweep', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Export & history', exact: true })
    .click();
  const updated = JSON.parse(
    await page
      .getByLabel('Payment configuration', { exact: true })
      .inputValue(),
  ) as { revision: string; accepts: { network: string; amount: string }[] };
  expect(updated.revision).toBe('2');
  expect(updated.accepts).toHaveLength(5);
  expect(updated.accepts.some((a) => a.network === 'eip155:1301')).toBe(false);
  expect(updated.accepts.every((a) => a.amount === '10000')).toBe(true);
});

test('depletion, committed recovery and claim have distinct behavior', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Use simulated merchant' }).click();
  await page.getByLabel('Simulation scenario').selectOption('depleted');
  await expect(
    page.getByRole('heading', {
      name: 'Waiting for maker liquidity',
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Simulate maker top-up', exact: true })
    .click();
  await expect(
    page.getByRole('heading', {
      name: 'Watching for eligible proceeds',
      exact: true,
    }),
  ).toBeVisible();
  await page.getByLabel('Simulation scenario').selectOption('committed');
  await page.getByRole('button', { name: 'Settlement', exact: true }).click();
  await expect(page.getByText(/Commit is irrevocable/)).toBeVisible();
  await expect(
    page.getByRole('button', { name: /expire|cancel/i }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Retry decision delivery', exact: true })
    .click();
  await expect(page.getByRole('status')).toContainText('Transaction confirmed');
  await page.getByLabel('Simulation scenario').selectOption('claimable');
  await page.getByRole('button', { name: 'Settlement', exact: true }).click();
  await page
    .getByRole('button', { name: 'Claim preferred entitlement', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'No active settlement', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Export & history', exact: true })
    .click();
  await expect(page.getByText(/9.950000 net USDC/)).toBeVisible();
});

test('desktop and narrow layouts stay accessible and produce UI evidence', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: 'Your revenue. One destination.' }),
  ).toBeVisible();
  await expect(
    page.getByText('9.990000', { exact: true }).first(),
  ).toBeVisible();
  await mkdir('docs/evidence/dashboard', { recursive: true });
  await page.screenshot({
    path: 'docs/evidence/dashboard/dashboard-desktop.png',
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole('button', { name: 'Use simulated merchant' }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: 'docs/evidence/dashboard/dashboard-mobile.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Use simulated merchant' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '0x0000…0001' })).toBeVisible();
});
