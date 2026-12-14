import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type Route,
  type TestInfo,
} from '@playwright/test';
import { withPooledBrowser } from '../packages/contracts/test-support/pooled-browser-process.js';
import { parseUsdc } from '../packages/shared/src/index.js';
import {
  derivedPooledMerchant,
  pooledAbis,
} from '../packages/shared/src/v02/index.js';
import { installPooledWallet } from './pooled-wallet.js';

test.use({ actionTimeout: 10_000, navigationTimeout: 20_000 });

async function continueToWallet(page: Page) {
  const review = page.getByRole('dialog', { name: 'Review transaction' });
  await expect(
    review.getByText('Estimated gas', { exact: true }),
  ).toBeVisible();
  await expect(review.getByText(/^[0-9,.]+ gas$/)).toBeVisible();
  await review.getByRole('button', { name: 'Continue to wallet' }).click();
}

function myPosition(page: Page) {
  return page.locator('section').filter({
    has: page.getByRole('heading', { name: 'My position', exact: true }),
  });
}

function estimatedFees(page: Page) {
  return myPosition(page)
    .getByText('Estimated fees earned', { exact: true })
    .locator('..')
    .getByRole('definition');
}

function ownershipPercentage(page: Page) {
  return myPosition(page)
    .getByText('of total pool liquidity', { exact: true })
    .locator('..')
    .getByRole('strong');
}

async function openTreasuryLink(page: Page, name: string, path: string) {
  const link = page.getByRole('link', { name, exact: true });
  await expect(link).toHaveAttribute('href', path);
  await link.click();
  await expect(page).toHaveURL(new URL(path, page.url()).href);
}

for (const width of [1440, 390]) {
  test(`wallets outside the manifest can take payments, supply liquidity and enable a Sweep at ${width}px`, async ({
    page,
    request,
  }, info) => {
    await newMerchantJourney(page, request, info, width);
  });
}

async function newMerchantJourney(
  page: Page,
  request: APIRequestContext,
  info: TestInfo,
  width: number,
) {
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: 950 });
  await withPooledBrowser(async (fixture) => {
    const { deployment, appUrl, urls } = fixture;
    const [source, destination] = deployment.routes;
    const base = fixture.chainAt(source!.chainId);
    const lasna = fixture.chainAt(deployment.coordinator.chainId).reader;
    const coordinator = {
      abi: pooledAbis.PooledCoordinator,
      address: deployment.coordinator.address,
    } as const;
    const wallets = await base.writer.request({ method: 'eth_accounts' });
    const owner = wallets[6]!;
    const lp = wallets[7]!;
    expect(
      deployment.merchants.map((merchant) => merchant.owner.toLowerCase()),
    ).not.toContain(owner.toLowerCase());
    expect(
      deployment.providers.map((provider) => provider.toLowerCase()),
    ).not.toContain(lp.toLowerCase());
    const merchant = derivedPooledMerchant(deployment.deploymentId, owner);
    const walletTransactions = await installPooledWallet(page, urls, owner);
    const visit = (path: string) => page.goto(new URL(path, appUrl).href);
    const txStatus = (label: string) =>
      page.getByRole('status').filter({ hasText: label });
    const vaultRpc = `**/api/v02/rpc/${source!.chainId}`;
    const rejectVaultRead = (route: Route) =>
      route.fulfill({ status: 503, json: { error: 'RPC unavailable' } });
    await visit('/treasury');
    await page.getByRole('button', { name: 'Connect wallet' }).first().click();
    for (const name of ['Vaults', 'Rebalancing', 'Withdraw funds'])
      await expect(
        page.getByRole('heading', { name, exact: true }),
      ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add a vault' })).toBeVisible();
    await info.attach(`treasury-home-${width}px`, {
      body: await page.screenshot({ fullPage: true, animations: 'disabled' }),
      contentType: 'image/png',
    });
    await page.route(vaultRpc, rejectVaultRead);
    await openTreasuryLink(page, 'Add a vault', '/treasury/vaults/new');
    await page
      .getByLabel('Vault network')
      .selectOption(String(source!.chainId));
    await expect(page.getByText(/Vault status unknown/).first()).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Switch to Base' }),
    ).toHaveCount(0);
    await page.unroute(vaultRpc, rejectVaultRead);
    await page.getByRole('button', { name: 'Retry Base vault read' }).click();
    await page
      .getByRole('button', { name: 'Switch to Base', exact: true })
      .click();
    await page.getByRole('button', { name: 'Open Base vault' }).click();
    const review = page.getByRole('dialog', { name: 'Review transaction' });
    await expect(
      review.getByText('Create a canonical USDC vault owned by this wallet.'),
    ).toBeVisible();
    await expect(review.getByText(owner, { exact: true })).toBeVisible();
    expect(walletTransactions).toHaveLength(0);
    await continueToWallet(page);
    await expect(txStatus('Merchant vault creation')).toContainText(
      'Transaction confirmed on this chain.',
    );
    const vault = await base.reader.readContract({
      abi: pooledAbis.PooledRouter,
      address: source!.router,
      functionName: 'merchantVault',
      args: [merchant.merchantId],
    });
    expect(vault).not.toMatch(/^0x0+$/);
    const enrollment = () =>
      lasna.readContract({
        ...coordinator,
        functionName: 'merchantVaults',
        args: [merchant.merchantId, BigInt(source!.chainId)],
      });
    expect(await enrollment()).toMatch(/^0x0+$/);
    const configPath = `/treasury/vaults/${source!.chainId}`;
    await openTreasuryLink(page, 'Configure Base vault', configPath);
    await page.getByRole('button', { name: 'Set up Base payments' }).click();
    await expect(
      page.getByRole('checkbox', { name: 'Base', exact: true }),
    ).toBeChecked();
    await expect(
      page.getByRole('checkbox', { name: 'Unichain', exact: true }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: 'Review payment settings' }).click();
    await page.evaluate(() => window.pooledTestWallet.declineNextSignature());
    const save = page.getByRole('button', { name: 'Save payment settings' });
    await save.click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Wallet request declined' }),
    ).toBeVisible();
    const optionsPath = `**/api/v02/merchants/${merchant.merchantId}/accepts`;
    await page.route(optionsPath, async (route) => {
      const response = await route.fetch();
      const options = await response.json();
      await route.fulfill({ response, json: { ...options, accepts: [] } });
    });
    await save.click();
    await expect(
      page.getByText(/Settings saved. Tidepool is waiting/),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Open payment link' }),
    ).toHaveCount(0);
    await page.unroute(optionsPath);
    const report = page.getByRole('link', { name: 'Open payment link' });
    await expect(report).toBeVisible({ timeout: 10_000 });
    const reportUrl = new URL((await report.getAttribute('href'))!, appUrl);
    const challenge = await request.get(reportUrl.href);
    expect(challenge.status()).toBe(402);
    expect(challenge.headers()['payment-required']).toBeTruthy();
    const paid = await fixture.buyReport(merchant.merchantId);
    const payment = JSON.parse(
      paid.split('\n').find((line) => line.startsWith('{"success"'))!,
    ) as { success: boolean; transaction: `0x${string}`; network: string };
    expect(payment.success).toBe(true);
    expect(payment.network).toBe(`eip155:${source!.chainId}`);
    expect(
      (await base.reader.getTransactionReceipt({ hash: payment.transaction }))
        .status,
    ).toBe('success');
    await openTreasuryLink(page, 'Back to Treasury', '/treasury');
    await expect(report).toBeVisible();
    const ledger = page.getByRole('list', {
      name: 'Incoming USDC payments',
    });
    const incoming = ledger.getByRole('link', {
      name: /Incoming.*0\.01 USDC.*Base.*Paid/i,
    });
    await expect(incoming).toHaveCount(1);
    await expect(incoming).toHaveAttribute(
      'href',
      `/treasury/receipts/${source!.chainId}/${payment.transaction}`,
    );
    await incoming.focus();
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('heading', { name: 'Payment receipt' }),
    ).toBeVisible();
    await page.reload();
    await expect(page.getByText('Paid for', { exact: true })).toBeVisible();
    await expect(
      page.getByText('Merchant treasury report', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(vault, { exact: true })).toBeVisible();
    await expect(
      page.getByText(payment.transaction, { exact: true }),
    ).toBeVisible();
    await info.attach(`first-paid-receipt-${width}px`, {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    const receiptPath = `**/api/v02/merchants/${merchant.merchantId}/receipts/${source!.chainId}/${payment.transaction}`;
    await page.route(receiptPath, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        receipts: Record<string, unknown>[];
      };
      for (const receipt of body.receipts) delete receipt.service;
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(
      page.getByText(payment.transaction, { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Paid for', { exact: true })).toHaveCount(0);
    await page.unroute(receiptPath);
    await page.getByRole('link', { name: 'Back to Treasury' }).click();
    await expect(incoming).toHaveCount(1);
    const endpointPath = `**/api/v02/merchants/${merchant.merchantId}/endpoint`;
    await page.route(endpointPath, async (route) => {
      const response = await route.fetch();
      const record = await response.json();
      await route.fulfill({
        response,
        json: { ...record, document: { ...record.document, expiresAt: '1' } },
      });
    });
    await expect(report).toHaveCount(0);
    await expect(incoming).toHaveCount(1);
    await openTreasuryLink(page, 'Configure Base vault', configPath);
    await expect(
      page.getByRole('button', { name: 'Renew payment settings' }),
    ).toBeVisible();
    await page.unroute(endpointPath);
    await expect(report).toBeVisible();
    await openTreasuryLink(page, 'Back to Treasury', '/treasury');
    expect(await enrollment()).toMatch(/^0x0+$/);
    const vaults = page.locator('section').filter({
      has: page.getByRole('heading', { name: 'Vaults', exact: true }),
    });
    await expect(vaults).toContainText('0.01 USDC');
    await openTreasuryLink(page, 'Withdraw funds', '/treasury/withdraw');
    await page.getByRole('button', { name: 'Withdraw free USDC' }).click();
    await page.getByLabel('Withdrawal amount (USDC)').fill('0.000001');
    await page.getByRole('button', { name: 'Review vault withdrawal' }).click();
    await continueToWallet(page);
    await expect(txStatus('Merchant vault withdrawal')).toContainText(
      'Transaction confirmed on this chain.',
    );
    await openTreasuryLink(page, 'Back to Treasury', '/treasury');
    expect(await enrollment()).toMatch(/^0x0+$/);

    expect((await fixture.addBaseReceipts(lp, 10_000_000n)).status).toBe(
      'success',
    );
    await page.evaluate((next) => window.pooledTestWallet.useAccount(next), lp);
    await visit('/pools/' + deployment.pool.poolId);
    await page.getByRole('button', { name: 'Provide liquidity' }).click();
    await page.getByLabel('Deposit amount (USDC)').fill('10');
    await page.getByRole('button', { name: 'Review deposit' }).click();
    await page.getByRole('button', { name: 'Approve USDC' }).click();
    await continueToWallet(page);
    await expect(txStatus('USDC approval')).toContainText(
      'Transaction confirmed on this chain.',
    );
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
    await continueToWallet(page);
    await expect(txStatus('Liquidity deposit')).toContainText(
      'Transaction confirmed on this chain.',
    );
    await visit('/liquidity');
    await expect(page.getByText('Queued', { exact: true })).toBeVisible();
    await expect(ownershipPercentage(page)).toHaveText('0%');
    await fixture.advanceEpoch();
    await expect(page.getByText('Added to your position')).toBeVisible();
    await expect(ownershipPercentage(page)).toHaveText('4.7619%');
    await expect(estimatedFees(page)).toHaveText('0 USDC');
    await info.attach(`my-position-${width}px`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    expect(
      await lasna.readContract({
        abi: pooledAbis.PoolShareRegister,
        address: deployment.pool.shareRegister,
        functionName: 'shares',
        args: [lp],
      }),
    ).toBe(10_000_000n);

    await page.evaluate(
      (next) => window.pooledTestWallet.useAccount(next),
      owner,
    );
    await visit('/treasury');
    await openTreasuryLink(page, 'Set up rebalancing', '/treasury/rebalancing');
    await page.getByRole('button', { name: 'Configure rebalancing' }).click();
    for (const name of [
      'Rebalancing mode',
      'Source chain',
      'Destination chain',
    ]) {
      const select = page.getByRole('combobox', { name, exact: true });
      await expect(select).toHaveCSS('appearance', 'none');
      expect(
        await select.evaluate(
          (element) =>
            getComputedStyle(element.parentElement!, '::after').insetInlineEnd,
        ),
      ).toBe('13px');
    }
    await expect(
      page.getByLabel('Maximum fee (USDC)'),
    ).toHaveAccessibleDescription(/Most you’ll pay in fees per transfer/);
    await expect(
      page.getByLabel('Validity (hours)'),
    ).toHaveAccessibleDescription(/How long this rule can start new transfers/);
    await info.attach(`rebalancing-fields-${width}px`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    await page.getByLabel('Trigger amount (USDC)').fill('0.009999');
    await page.getByLabel('Lot amount (USDC)').fill('0.005');
    await page.getByLabel('Maximum fee (USDC)').fill('0.001');
    await page.getByRole('button', { name: 'Review policy' }).click();
    await page.getByRole('button', { name: 'Switch to Lasna' }).click();
    await fixture.pauseCoordinator(true);
    await page.getByRole('button', { name: 'Save policy' }).click();
    await continueToWallet(page);
    expect((await fixture.setDestinationCallbackDebt(1n)).status).toBe(
      'success',
    );
    await page
      .getByRole('button', { name: 'Publish policy preferences' })
      .click();
    await expect(
      page.getByText('A coordinator or callback reserve needs native funding.'),
    ).toBeVisible();
    expect((await fixture.setDestinationCallbackDebt(0n)).status).toBe(
      'success',
    );
    await fixture.pauseCoordinator(false);
    await fixture.chainAt(deployment.coordinator.chainId).writer.writeContract({
      abi: pooledAbis.PooledCoordinator,
      address: deployment.coordinator.address,
      functionName: 'reconcile',
      args: [BigInt(source!.chainId), vault],
    });
    await expect
      .poll(
        async () =>
          (await fixture.treasury()).intents.find(
            ({ terms }) => terms.merchantId === merchant.merchantId,
          )?.status,
        { timeout: 35_000 },
      )
      .toBe('COMPLETED');
    expect(await enrollment()).toBe(vault);
    const intent = (await fixture.treasury()).intents.find(
      ({ terms }) => terms.merchantId === merchant.merchantId,
    )!;
    expect(intent.decision).toBe('COMMIT');
    const settlementReceipts = [];
    for (const route of [source!, destination!]) {
      const { reader } = fixture.chainAt(route.chainId);
      const logs = await reader.getContractEvents({
        abi: pooledAbis.PooledRouter,
        address: route.router,
        eventName: 'Evidence',
        fromBlock: BigInt(route.startBlock),
        toBlock: 'latest',
        strict: true,
      });
      const leg = logs.findLast(
        ({ args }) => args.subject === intent.matchId && args.kind === 1,
      );
      expect(leg).toBeDefined();
      const receipt = await reader.getTransactionReceipt({
        hash: leg!.transactionHash,
      });
      expect(receipt.status).toBe('success');
      settlementReceipts.push({
        chainId: route.chainId,
        matchId: intent.matchId,
        transactionHash: receipt.transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
      });
      const state = await reader.readContract({
        abi: pooledAbis.PooledRouter,
        address: route.router,
        functionName: 'legs',
        args: [intent.matchId],
      });
      expect(state[3]).toBe(5);
    }
    await visit('/treasury/intents/' + intent.matchId);
    await expect(
      page.getByRole('heading', { name: 'Origin chain receipts' }),
    ).toBeVisible();
    await expect(
      page.getByText('Origin receipt', { exact: false }),
    ).toHaveCount(2);
    await info.attach('permissionless-onboarding-proof', {
      contentType: 'application/json',
      body: JSON.stringify(
        {
          deploymentId: deployment.deploymentId,
          merchant,
          vault,
          lp,
          payment,
          walletTransactions,
          decision: intent.decision,
          settlementReceipts,
        },
        null,
        2,
      ),
    });
  }, info.parallelIndex * 100);
}

async function capture(page: Page, info: TestInfo, surface: string) {
  for (const [size, width, height] of [
    ['desktop', 1440, 1040],
    ['narrow', 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    const screenshot = await page.screenshot({
      fullPage: true,
      animations: 'disabled',
    });
    await info.attach(`${surface}-${size}`, {
      body: screenshot,
      contentType: 'image/png',
    });
  }
  await page.setViewportSize({ width: 1440, height: 1040 });
}

test('pooled product journeys use wallet transactions and restored protocol state', async ({
  page,
  request,
}, info) => {
  test.setTimeout(180_000);
  await withPooledBrowser(async (fixture) => {
    const { deployment, appUrl, urls } = fixture;
    const provider = deployment.providers[1]!;
    const merchant = deployment.merchants[0]!;
    const walletWrites = await installPooledWallet(page, urls, provider);
    const opening = await fixture.releaseAccounting();
    expect(opening.sharesAtomic).toBe('200000000');
    const visit = (path: string) => page.goto(new URL(path, appUrl).href);

    const workerRead = '**/api/v02/treasury';
    await page.route(workerRead, (route) => route.fulfill({ status: 503 }));
    await visit('/pools');
    const pools = page.getByRole('table', { name: 'Available pools' });
    const pool = pools.getByRole('link', { name: 'Base / Unichain USDC' });
    await expect(pool).toBeVisible();
    for (const name of ['Pool', 'Base', 'Unichain']) {
      await expect(
        pools.getByRole('columnheader', { name, exact: true }),
      ).toBeVisible();
    }
    await expect(
      page.getByText('Liquidity network', { exact: true }),
    ).toHaveCount(0);
    await expect(
      pools.getByText('Live inventory', { exact: true }),
    ).toBeVisible();
    const inventoryCells = pools.getByRole('cell');
    await expect(inventoryCells.nth(0)).toContainText('100 USDC');
    await expect(inventoryCells.nth(1)).toContainText('100 USDC');
    await capture(page, info, 'pool-table');
    const unichainRpc = `**/api/v02/rpc/${deployment.routes[1]!.chainId}`;
    await page.route(unichainRpc, (route) =>
      route.fulfill({ status: 503, json: { error: 'RPC unavailable' } }),
    );
    await page.reload();
    await expect(inventoryCells.nth(0)).toContainText('100 USDC');
    await expect(inventoryCells.nth(1)).toContainText('Unknown');
    await pool.click();
    await expect(
      page.getByRole('heading', { name: 'Provide liquidity' }),
    ).toBeVisible();
    const baseInventory = page.getByLabel('Base pooled inventory', {
      exact: true,
    });
    const unichainInventory = page.getByLabel('Unichain pooled inventory', {
      exact: true,
    });
    await expect(baseInventory).toContainText('100 USDC');
    await expect(unichainInventory).toContainText('Unknown');
    await expect(page.getByText('Fee history is unavailable.')).toBeVisible();
    await page.getByRole('button', { name: 'Connect wallet' }).first().click();
    await page.getByRole('button', { name: 'Provide liquidity' }).click();
    await page.getByLabel('Deposit amount (USDC)').fill('10');
    const retryPoolReads = page.getByRole('button', {
      name: 'Retry pool reads',
    });
    await expect(retryPoolReads).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Review deposit' }),
    ).toBeDisabled();
    await page.unroute(unichainRpc);
    await retryPoolReads.click();
    await page.getByRole('button', { name: 'Refresh inventory' }).click();
    await expect(unichainInventory).toContainText('100 USDC');
    await capture(page, info, 'pool-detail');
    await page.getByRole('button', { name: 'Review deposit' }).click();
    await expect(
      page.getByRole('heading', { name: 'Deposit review' }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.pooledTestWallet.declineNextSwitch());
    await page.getByRole('button', { name: 'Switch to Base' }).click();
    await expect(page.getByText(/Wallet request declined/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Switch to Base' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Switch to Base' }).click();
    await page.evaluate(() => window.pooledTestWallet.declineNextSignature());
    await page.getByRole('button', { name: 'Approve USDC' }).click();
    await continueToWallet(page);
    await expect(page.getByText(/Wallet request declined/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Approve USDC' }),
    ).toBeEnabled();
    await page.getByRole('button', { name: 'Approve USDC' }).click();
    await continueToWallet(page);
    await expect(
      page.getByRole('status').filter({ hasText: 'USDC approval' }),
    ).toContainText('Transaction confirmed on this chain.');
    const writesBeforeReview = walletWrites.length;
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
    await expect(
      page.getByRole('dialog', { name: 'Review transaction' }),
    ).toBeVisible();
    await page.route(unichainRpc, (route) =>
      route.fulfill({ status: 503, json: { error: 'RPC unavailable' } }),
    );
    await continueToWallet(page);
    await expect(retryPoolReads).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Confirm deposit' }),
    ).toBeDisabled();
    expect(walletWrites).toHaveLength(writesBeforeReview);
    await page.unroute(unichainRpc);
    await retryPoolReads.click();
    const receipts = '**/api/v02/rpc/31337';
    await page.route(receipts, async (route) => {
      type RpcCall = { id: number; method: string };
      const payload = route.request().postDataJSON() as RpcCall | RpcCall[];
      if (!Array.isArray(payload)) {
        if (payload.method === 'eth_getTransactionReceipt')
          await route.fulfill({
            json: { jsonrpc: '2.0', id: payload.id, result: null },
          });
        else await route.continue();
        return;
      }
      const receiptIds = new Set(
        payload
          .filter((c) => c.method === 'eth_getTransactionReceipt')
          .map((c) => c.id),
      );
      if (receiptIds.size === 0) {
        await route.continue();
        return;
      }
      if (receiptIds.size === payload.length) {
        await route.fulfill({
          json: payload.map((c) => ({
            jsonrpc: '2.0',
            id: c.id,
            result: null,
          })),
        });
        return;
      }
      const response = await route.fetch();
      const results = (await response.json()) as { id: number }[];
      const patched = results.map((item) =>
        receiptIds.has(item.id)
          ? { jsonrpc: '2.0', id: item.id, result: null }
          : item,
      );
      await route.fulfill({ response, json: patched });
    });
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
    await continueToWallet(page);
    await expect(
      page.getByRole('status').filter({ hasText: 'Liquidity deposit' }),
    ).toContainText('awaiting receipt');
    await page.unroute(receipts);
    await expect(
      page.getByRole('status').filter({ hasText: 'Liquidity deposit' }),
    ).toContainText('Transaction confirmed on this chain.', {
      timeout: 12_000,
    });
    await page.setViewportSize({ width: 1440, height: 1040 });
    await visit('/liquidity');
    await expect(page.getByText('Queued', { exact: true })).toBeVisible();
    await fixture.advanceEpoch();
    await page.reload();
    await expect(page.getByText('Added to your position')).toBeVisible();
    await expect(ownershipPercentage(page)).toHaveText('4.7619%');
    await page
      .getByLabel('Percent of your available position to withdraw')
      .fill('50');
    await page.getByRole('button', { name: 'Review withdrawal' }).click();
    await expect(
      page.getByRole('heading', { name: 'Withdrawal review' }),
    ).toBeVisible();
    // Five of 210 total units redeem against 110 Base and 100 Unichain USDC.
    await expect(page.getByText('Base minimum').locator('..')).toContainText(
      '2.619047 USDC',
    );
    await expect(
      page.getByText('Unichain minimum').locator('..'),
    ).toContainText('2.380952 USDC');
    await page.unroute(workerRead);

    // The web bridge can read chain state but cannot issue wallet writes.
    const forbidden = await request.post(
      new URL('/api/v02/rpc/31339', appUrl).href,
      {
        data: {
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_sendTransaction',
          params: [],
        },
      },
    );
    expect(forbidden.ok()).toBe(false);
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      merchant.owner,
    );
    await visit('/treasury');
    await expect(
      page.getByRole('heading', { name: 'Vaults', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Open payment link' }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Your merchant balances' }),
    ).toHaveCount(0);
    await capture(page, info, 'merchant-treasury');
    await expect(
      page.getByRole('link', { name: 'Configure Base vault' }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Set up rebalancing' }),
    ).toBeVisible();
    const endpoint = new URL(
      '/api/v02/merchants/' + merchant.merchantId + '/endpoint',
      appUrl,
    ).href;
    const original = await (await request.get(endpoint)).json();
    const wrongMerchant = deployment.merchants[1]!;
    const wrongEndpoint = new URL(
      '/api/v02/merchants/' + wrongMerchant.merchantId + '/endpoint',
      appUrl,
    ).href;
    expect(
      (await request.put(wrongEndpoint, { data: original })).status(),
    ).toBe(400);

    async function saveAcceptance(both: boolean) {
      await page.getByRole('button', { name: 'Edit payment settings' }).click();
      await page.getByRole('checkbox', { name: 'Unichain' }).setChecked(both);
      await page
        .getByRole('button', { name: 'Review payment settings' })
        .click();
      const switchChain = page.getByRole('button', { name: /Switch to Lasna/ });
      if (await switchChain.isVisible()) await switchChain.click();
      await page.getByRole('button', { name: 'Save payment settings' }).click();
      await expect(
        page.getByRole('button', { name: 'Edit payment settings' }),
      ).toBeVisible();
      const published = await (await request.get(endpoint)).json();
      expect(published.document.acceptedChainIds).toEqual(
        both ? [31337, 31338] : [31337],
      );
      expect((await request.put(endpoint, { data: published })).status()).toBe(
        200,
      );
    }
    await openTreasuryLink(
      page,
      'Configure Unichain vault',
      '/treasury/vaults/31338',
    );
    await saveAcceptance(false);
    await saveAcceptance(true);
    expect((await request.put(endpoint, { data: original })).status()).toBe(
      409,
    );

    await openTreasuryLink(page, 'Back to Treasury', '/treasury');
    await openTreasuryLink(page, 'Set up rebalancing', '/treasury/rebalancing');
    await page.getByRole('button', { name: 'Configure rebalancing' }).click();
    await page.getByLabel('Rebalancing mode').selectOption('strict');
    await page.getByRole('button', { name: 'Review policy' }).click();
    await page.getByRole('button', { name: 'Save policy' }).click();
    await continueToWallet(page);
    await page
      .getByRole('button', { name: 'Publish policy preferences' })
      .click();
    await expect
      .poll(async () => {
        const published = await (await request.get(endpoint)).json();
        return published.document.treasury;
      })
      .toEqual({
        policyRevision: '2',
        destinationsInPreferenceOrder: [31338],
        allowRetainLocally: false,
      });

    await expect
      .poll(
        async () =>
          (await fixture.treasury()).policies.find(
            (p) => p.merchantId === merchant.merchantId,
          )?.revision,
      )
      .toBe('2');
    const balanceBefore = (await fixture.treasury()).merchantBalances.find(
      (balance) =>
        balance.merchantId === merchant.merchantId && balance.chainId === 31337,
    )?.free;
    await visit('/pools/' + deployment.pool.poolId);
    await page.getByRole('button', { name: 'Provide liquidity' }).click();
    await page.getByLabel('Deposit amount (USDC)').fill('5');
    await page.getByRole('button', { name: 'Review deposit' }).click();
    await page.getByRole('button', { name: 'Switch to Base' }).click();
    await page.getByRole('button', { name: 'Approve USDC' }).click();
    await continueToWallet(page);
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
    await continueToWallet(page);
    await expect(
      page.getByRole('status').filter({ hasText: 'Liquidity deposit' }),
    ).toContainText('Transaction confirmed on this chain.', {
      timeout: 12_000,
    });
    await fixture.advanceEpoch();
    await visit('/liquidity');
    await expect(page.getByText('Added to your position')).toBeVisible();
    await expect(ownershipPercentage(page)).toHaveText('2.3255%');
    const balanceAfter = (await fixture.treasury()).merchantBalances.find(
      (balance) =>
        balance.merchantId === merchant.merchantId && balance.chainId === 31337,
    )?.free;
    expect(balanceBefore).toBe('49990000');
    expect(balanceAfter).toBe(balanceBefore);

    const pause = await fixture.pauseCoordinator(true);
    await expect
      .poll(async () => (await fixture.treasury()).availability)
      .toBe('treasury_paused');
    await fixture.buyReport();
    await expect
      .poll(
        async () =>
          (await fixture.treasury()).merchantBalances.find(
            (b) => b.merchantId === merchant.merchantId && b.chainId === 31337,
          )?.free,
      )
      .toBe('50000000');
    const paused = await fixture.treasury();
    expect(paused.intents).toHaveLength(0);
    const debt =
      await fixture.setDestinationCallbackDebt(1_000_000_000_000_000n);
    expect(debt.status).toBe('success');
    const unfunded = await fixture.treasury();
    await fixture.blockDestinationTransfers(true);
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      deployment.operator,
    );
    await visit('/operator/v02');
    const unichainFunding = page.locator('#funding-31338');
    await expect(
      unichainFunding.getByText(
        'Top up the reserve from your wallet to pay the provider debt.',
      ),
    ).toBeVisible();
    await unichainFunding
      .getByRole('button', { name: 'Top up reserve' })
      .click();
    await page.getByLabel('Top-up amount (ETH)').fill('0.001');
    await page
      .getByRole('button', { name: 'Switch to Unichain', exact: true })
      .click();
    await page.getByRole('button', { name: 'Confirm reserve top-up' }).click();
    await continueToWallet(page);
    await expect(
      page.getByRole('status').filter({ hasText: 'Native reserve top-up' }),
    ).toContainText('Transaction confirmed on this chain.');
    await expect
      .poll(
        async () =>
          (await fixture.treasury()).feeReserves.find(
            (r) => r.chainId === 31338,
          )?.debt,
      )
      .toBe('0');
    const resume = await fixture.pauseCoordinator(false);
    await fixture.chainAt(deployment.coordinator.chainId).writer.writeContract({
      abi: pooledAbis.PooledCoordinator,
      address: deployment.coordinator.address,
      functionName: 'reconcile',
      args: [
        31337n,
        deployment.routes[0]!.merchantVaults.find(
          (v) => v.merchantId === merchant.merchantId,
        )!.vault,
      ],
    });
    await expect
      .poll(async () => (await fixture.treasury()).intents[0]?.destination, {
        timeout: 25_000,
      })
      .toBe('COMMITTED_UNPAID');
    const stalled = await fixture.treasury();
    const blocked = stalled.intents[0]!;
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      merchant.owner,
    );
    await visit('/treasury/intents/' + blocked.matchId);
    await expect(page.getByText('Claimable', { exact: true })).toBeVisible();
    await visit('/operator/v02/intents/' + blocked.matchId);
    await expect(page.getByText('Claimable', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Request authenticated status' }),
    ).toHaveCount(0);
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      deployment.operator,
    );
    await visit('/operator/v02');
    await expect(
      page.getByRole('heading', { name: 'Settlement incidents' }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Bound transfer needs attention' }),
    ).toBeVisible();
    await capture(page, info, 'operator-incidents');
    await page.getByRole('link', { name: /Inspect intent/ }).click();
    await page.getByRole('button', { name: 'Switch to Lasna' }).first().click();
    for (const [name, receipt] of [
      ['Request authenticated status', 'Authenticated origin status requested'],
      ['Redeliver recorded decision', 'Recorded decision redelivery requested'],
    ]) {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: receipt }),
      ).toContainText('Transaction confirmed on this chain.');
    }
    await page.getByRole('button', { name: 'Switch to Unichain' }).click();
    await expect(
      page.getByRole('button', { name: 'Retry bound payout' }),
    ).toBeVisible();
    await fixture.blockDestinationTransfers(false);
    await page.getByRole('button', { name: 'Retry bound payout' }).click();
    await continueToWallet(page);
    await expect
      .poll(async () => (await fixture.treasury()).intents[0]?.status, {
        timeout: 25_000,
      })
      .toBe('COMPLETED');
    await expect
      .poll(async () => (await fixture.treasury()).fees.length)
      .toBe(1);
    const settled = await fixture.treasury();
    const complete = settled.intents[0]!;
    expect(complete.matchId).toBe(blocked.matchId);
    expect(complete.source).toBe('PAID');
    expect(complete.destination).toBe('PAID');
    expect(settled.fees.map(({ kind, matchId }) => [kind, matchId])).toEqual([
      ['allocated', complete.matchId],
    ]);
    const closing = await fixture.releaseAccounting();
    expect(closing.sharesAtomic).toBe('215000000');
    expect(closing.positions.map(({ shares }) => shares)).toEqual([
      '200000000',
      '10000000',
      '5000000',
    ]);
    for (const [index, token] of closing.tokens.entries())
      expect(token.totalUsdcAtomic).toBe(
        opening.tokens[index]!.totalUsdcAtomic,
      );

    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      provider,
    );
    await visit('/liquidity');
    const feeEstimate = estimatedFees(page);
    await expect(feeEstimate).toHaveText(/^[0-9.]+ USDC$/);
    const earned = (BigInt(complete.terms.poolFee) * 10n) / 215n;
    expect(earned).toBeGreaterThan(0n);
    expect(
      parseUsdc((await feeEstimate.innerText()).replace(' USDC', '')),
    ).toBe(earned);

    // Both merchants have 50 Base USDC. The earlier payout left too little
    // Unichain inventory for another Sweep. Only the flexible mandate can retain.
    const base = deployment.routes[0]!;
    for (const binding of base.merchantVaults)
      expect(
        (await fixture.addBaseReceipts(binding.vault, 50_000_000n)).status,
      ).toBe('success');
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      merchant.owner,
    );
    await visit('/treasury');
    await openTreasuryLink(page, 'Set up rebalancing', '/treasury/rebalancing');
    await expect(
      page.getByText(
        'Available destination inventory is below the payout plus its retained floor.',
      ),
    ).toBeVisible({ timeout: 20_000 });
    const policy = (await fixture.treasury()).policies;

    expect(walletWrites.length).toBeGreaterThan(0);
    const walletReceipts = await Promise.all(
      walletWrites.map(async ({ chainId, hash }) => {
        const receipt = await fixture
          .chainAt(chainId)
          .reader.getTransactionReceipt({ hash });
        expect(receipt.status).toBe('success');
        return {
          chainId,
          hash,
          blockNumber: receipt.blockNumber.toString(),
          gasUsed: receipt.gasUsed.toString(),
        };
      }),
    );
    await info.attach('local-release-proof', {
      contentType: 'application/json',
      body: JSON.stringify(
        {
          runtime: 'three local Hardhat EVMs',
          deployment,
          opening,
          closing,
          merchantBaseFreeBeforeLpDeposit: balanceBefore,
          merchantBaseFreeAfterLpDeposit: balanceAfter,
          pause: {
            hash: pause.transactionHash,
            sponsorship: paused.sponsorship,
            intents: paused.intents,
          },
          resume: resume.transactionHash,
          providerDebt: {
            hash: debt.transactionHash,
            availability: unfunded.availability,
            reserves: unfunded.feeReserves,
          },
          blocked,
          complete,
          fees: settled.fees,
          finalInventory: settled.inventory,
          policy,
          walletReceipts,
        },
        null,
        2,
      ),
    });
  }, info.parallelIndex * 100);
});
