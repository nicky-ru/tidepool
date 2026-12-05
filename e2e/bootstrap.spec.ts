import { test, expect } from '@playwright/test';

test('renders the Tidepool landing page at / and navigates to /treasury', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/);
  await expect(page).toHaveTitle('Tidepool');
  await expect(
    page.getByRole('heading', {
      name: 'Get paid on any chain. Set one rule. Forget it.',
    }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Open Treasury' }).first().click();
  await expect(page).toHaveURL(/\/treasury$/);
  await expect(
    page.getByRole('heading', { name: 'Merchant treasury' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Treasury', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
});

test('opens Tidepool Treasury from /testnet', async ({ page }) => {
  await page.goto('/testnet');
  await expect(page).toHaveURL(/\/treasury$/);
  await expect(page).toHaveTitle('Tidepool');
  await expect(
    page.getByRole('heading', { name: 'Merchant treasury' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Treasury', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
});

test('recovers the Lasna wallet label after a failed startup chain read', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let chainReads = 0;
    Object.defineProperty(window, 'ethereum', {
      value: {
        async request({ method }: { method: string }) {
          if (method === 'eth_accounts')
            return ['0x0000000000000000000000000000000000000001'];
          if (method === 'eth_chainId') {
            if (++chainReads === 1) throw new Error('Wallet is still starting');
            return '0x512577';
          }
          throw new Error('Unexpected wallet request');
        },
      },
    });
  });
  await page.goto('/treasury');
  const account = page.locator('.p02-account');
  await expect(account).toContainText('Network unknown');
  await expect(account).toContainText('Lasna');
});
