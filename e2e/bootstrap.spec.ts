import { test, expect } from '@playwright/test';

test('renders the Tidepool landing page at / and navigates to /treasury', async ({
  page,
}) => {
  await page.route('**/api/v1/manifest', (route) =>
    route.fulfill({
      json: { onboarding: { enabled: false, acceptedChains: [] } },
    }),
  );
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/);
  await expect(page).toHaveTitle('Tidepool');
  await expect(
    page.getByRole('heading', {
      name: 'Accept USDC on Base Sepolia and Unichain Sepolia.',
    }),
  ).toBeVisible();
  await expect(
    page.getByText('Sponsored onboarding is currently unavailable.', {
      exact: false,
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

test('serves static agent discovery assets without SPA HTML fallback', async ({
  request,
}) => {
  const skill = await request.get('/SKILL.md');
  expect(skill.status()).toBe(200);
  const skillText = await skill.text();
  expect(skillText).toContain('# Tidepool Agent Skill');
  expect(skillText).not.toContain('<!doctype html>');

  const llms = await request.get('/llms.txt');
  expect(llms.status()).toBe(200);
  const llmsText = await llms.text();
  expect(llmsText).toContain('# Tidepool');
  expect(llmsText).toContain('/SKILL.md');
  expect(llmsText).not.toContain('<!doctype html>');

  const registration = await request.get(
    '/.well-known/agent-registration.json',
  );
  expect(registration.status()).toBe(200);
  const regText = await registration.text();
  expect(regText).not.toContain('<!doctype html>');
  const regJson = JSON.parse(regText) as {
    type: string;
    name: string;
    x402Support: boolean;
    active: boolean;
    services: { name: string; endpoint: string }[];
  };
  expect(regJson.type).toBe(
    'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  );
  expect(regJson.name).toBe('Tidepool');
  expect(regJson.x402Support).toBe(true);
  expect(regJson.active).toBe(true);
  expect(regJson.services.length).toBeGreaterThanOrEqual(5);

  const icon = await request.get('/tidepool-icon.svg');
  expect(icon.status()).toBe(200);
  const iconText = await icon.text();
  expect(iconText).toContain('<svg');
  expect(iconText).not.toContain('<!doctype html>');
});
