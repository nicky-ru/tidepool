import { expect, test as base } from '@playwright/test';
import { withDashboardFixture } from '../packages/contracts/test-support/dashboard-process.js';

const test = base.extend<{ fixtureUrl: string }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructured fixture dependencies.
  fixtureUrl: async ({}, use) => withDashboardFixture(use),
});

test.describe.configure({ timeout: 60_000 });

test('dashboard reads a committed Sweep and its completed payout from local contracts', async ({
  fixtureUrl,
  page,
  request,
}) => {
  await page.route(
    /\/__integration\/(?:deployment|rpc\/\d+)$/,
    async (route) => {
      const pathname = new URL(route.request().url()).pathname.slice(
        '/__integration'.length,
      );
      const response = await route.fetch({
        url: new URL(pathname, fixtureUrl).href,
        maxRedirects: 0,
      });
      await route.fulfill({ response });
    },
  );
  await page.goto('/integrated-dashboard.html');
  await expect(
    page.getByText('Local Hardhat integration', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('3 of 3 ready', { exact: true })).toBeVisible();

  const source = page.getByRole('row', { name: /Local chain 1301/ });
  const preferred = page.getByRole('row', { name: /Local chain 84532/ });
  const secondary = page.getByRole('row', { name: /Local chain 11155111/ });
  await expect(
    source.getByText('10.000000 reserved', { exact: true }),
  ).toBeVisible();
  await expect(
    preferred.getByText('9.950000 reserved', { exact: true }),
  ).toBeVisible();
  await expect(preferred.getByRole('cell').nth(1)).toHaveText(
    /^0\.000000\s*Coordinator estimate: 0\.000000$/,
  );
  await expect(secondary.getByRole('cell').nth(1)).toHaveText(
    /^0\.000000\s*Coordinator estimate: 0\.000000$/,
  );

  await page.getByRole('button', { name: 'Settlement', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'committed', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('10.000000 gross USDC · 9.950000 net USDC', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Commit is irrevocable/)).toBeVisible();
  await expect(page.getByText(/Source leg · prepared/)).toBeVisible();
  await expect(page.getByText(/Preferred leg · prepared/)).toBeVisible();

  await expect(
    await request.post(new URL('/settle', fixtureUrl).href),
  ).toBeOK();
  await page.getByRole('button', { name: /Refresh state/ }).click();
  await expect(
    page.getByRole('heading', { name: 'No active settlement', exact: true }),
  ).toBeVisible();

  await page
    .getByRole('button', { name: 'Export & history', exact: true })
    .click();
  await expect(
    page.getByText('completed · 9.950000 net USDC', { exact: true }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await expect(preferred.getByRole('cell').nth(1)).toHaveText(
    /^9\.950000\s*Coordinator estimate: 9\.950000$/,
  );
  await expect(source.getByRole('cell').nth(3)).toHaveText(
    /^10\.000000\s*Coordinator estimate: 10\.000000\s*0\.000000 reserved$/,
  );
  await expect(page.getByRole('alert')).toHaveCount(0);
});
