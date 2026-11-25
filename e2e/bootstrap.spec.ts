import { test, expect } from '@playwright/test';

for (const path of ['/', '/testnet']) {
  test(`opens Tidepool Treasury from ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page).toHaveURL(/\/treasury$/);
    await expect(page).toHaveTitle('Tidepool');
    await expect(
      page.getByRole('heading', { name: 'Merchant treasury' }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Treasury', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
  });
}
