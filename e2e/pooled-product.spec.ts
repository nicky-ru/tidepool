import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { withPooledBrowser } from '../packages/contracts/test-support/pooled-browser-process.js';
import { installPooledWallet } from './pooled-wallet.js';

test.use({ actionTimeout: 10_000, navigationTimeout: 20_000 });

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

    await visit('/pools');
    await expect(
      page.getByRole('heading', { name: /Base \/ Unichain USDC/ }),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Open pool' }).click();
    await expect(
      page.getByRole('heading', { name: 'Provide liquidity' }),
    ).toBeVisible();
    await capture(page, info, 'pool-detail');
    await page.getByRole('button', { name: 'Connect wallet' }).first().click();
    await page.getByRole('button', { name: 'Provide liquidity' }).click();
    await page.getByLabel('Deposit amount (USDC)').fill('10');
    const treasuryRead = '**/api/v02/treasury';
    await page.route(treasuryRead, (route) => route.fulfill({ status: 503 }));
    await page.getByRole('button', { name: 'Refresh data' }).click();
    await expect(
      page.getByRole('button', { name: 'Review deposit' }),
    ).toBeDisabled();
    await page.unroute(treasuryRead);
    await page.getByRole('button', { name: 'Retry data' }).click();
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
    await expect(page.getByText(/Wallet request declined/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Approve USDC' }),
    ).toBeEnabled();
    await page.getByRole('button', { name: 'Approve USDC' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'USDC approval' }),
    ).toContainText('Transaction confirmed on this chain.');
    const receipts = '**/api/v02/rpc/31337';
    await page.route(receipts, async (route) => {
      const rpc = route.request().postDataJSON() as {
        id: number;
        method: string;
      };
      if (rpc.method === 'eth_getTransactionReceipt')
        await route.fulfill({
          json: { jsonrpc: '2.0', id: rpc.id, result: null },
        });
      else await route.continue();
    });
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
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
    await expect(page.getByText(/10(?:\.0+)? shares credited/i)).toBeVisible();
    await page.getByLabel('Shares to redeem').fill('5');
    await page.getByRole('button', { name: 'Review withdrawal' }).click();
    await expect(
      page.getByRole('heading', { name: 'Withdrawal review' }),
    ).toBeVisible();
    await expect(page.getByText('Base minimum')).toBeVisible();
    await expect(page.getByText('Unichain minimum')).toBeVisible();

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
      page.getByRole('heading', { name: 'Your merchant balances' }),
    ).toBeVisible();
    await expect(page.getByText('Accepting', { exact: true })).toHaveCount(2);
    await capture(page, info, 'merchant-buckets');
    await expect(
      page.getByRole('button', { name: 'Edit payment chains' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Configure rebalancing' }),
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
      await page.getByRole('button', { name: 'Edit payment chains' }).click();
      await page.getByRole('checkbox', { name: 'Unichain' }).setChecked(both);
      await page.getByRole('button', { name: 'Review acceptance' }).click();
      const switchChain = page.getByRole('button', { name: /Switch to Lasna/ });
      if (await switchChain.isVisible()) await switchChain.click();
      await page.getByRole('button', { name: 'Save acceptance' }).click();
      await expect(
        page.getByRole('button', { name: 'Edit payment chains' }),
      ).toBeVisible();
      const published = await (await request.get(endpoint)).json();
      expect(published.document.acceptedChainIds).toEqual(
        both ? [31337, 31338] : [31337],
      );
      expect((await request.put(endpoint, { data: published })).status()).toBe(
        200,
      );
    }
    await saveAcceptance(false);
    await saveAcceptance(true);
    expect((await request.put(endpoint, { data: original })).status()).toBe(
      409,
    );

    await page.getByRole('button', { name: 'Configure rebalancing' }).click();
    await page.getByLabel('Rebalancing mode').selectOption('strict');
    await page.getByRole('button', { name: 'Review policy' }).click();
    await page.getByRole('button', { name: 'Save policy' }).click();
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
    await page.getByRole('button', { name: 'Confirm deposit' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Liquidity deposit' }),
    ).toContainText('Transaction confirmed on this chain.', {
      timeout: 12_000,
    });
    await fixture.advanceEpoch();
    await visit('/liquidity');
    await expect(page.getByText(/5(?:\.0+)? shares credited/i)).toBeVisible();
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
      .poll(async () => (await fixture.treasury()).sponsorship.length)
      .toBe(1);
    const paused = await fixture.treasury();
    expect(paused.intents).toHaveLength(0);
    const debt =
      await fixture.setDestinationCallbackDebt(1_000_000_000_000_000n);
    expect(debt.status).toBe('success');
    await fixture.blockDestinationTransfers(true);
    const resume = await fixture.pauseCoordinator(false);
    await expect
      .poll(async () => (await fixture.treasury()).availability)
      .toBe('native_funding');
    const unfunded = await fixture.treasury();
    expect(unfunded.intents).toHaveLength(0);
    expect(
      unfunded.merchantBalances.find(
        (b) => b.merchantId === merchant.merchantId && b.chainId === 31337,
      )?.free,
    ).toBe('50000000');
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
    await expect
      .poll(async () => (await fixture.treasury()).intents[0]?.status, {
        timeout: 25_000,
      })
      .toBe('COMPLETED');
    await expect
      .poll(async () => (await fixture.treasury()).fees.length)
      .toBe(2);
    const settled = await fixture.treasury();
    const complete = settled.intents[0]!;
    expect(complete.matchId).toBe(blocked.matchId);
    expect(complete.source).toBe('PAID');
    expect(complete.destination).toBe('PAID');
    expect(settled.fees.map(({ kind, matchId }) => [kind, matchId])).toEqual([
      ['allocated', complete.matchId],
      ['collected', complete.matchId],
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
    await expect(
      page.getByText(
        'Available destination inventory is below the payout plus its retained floor.',
      ),
    ).toBeVisible({ timeout: 20_000 });
    await page.evaluate(
      (account) => window.pooledTestWallet.useAccount(account),
      wrongMerchant.owner,
    );
    await expect(
      page
        .getByText(
          'Authorized local retention avoids a cross-chain settlement fee.',
        )
        .first(),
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
  });
});
