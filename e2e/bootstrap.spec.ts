import { test, expect } from '@playwright/test';
test('dashboard reads shared USDC fixtures through the protocol adapter', async ({
  page,
}) => {
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: 'Treasury overview', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Simulated treasury', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('9.950000', { exact: false }).first(),
  ).toBeVisible();
});
