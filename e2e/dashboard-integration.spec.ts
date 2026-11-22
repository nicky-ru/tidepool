import { expect, test as base, type Page } from '@playwright/test';
import { withDashboardFixture } from '../packages/contracts/test-support/dashboard-process.js';

type WalletTransaction = {
  chainId: string;
  from: string;
  to: string;
  data: string;
  value: string;
  gas?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
};

const test = base.extend<{ fixtureUrl: string; onboardingFixtureUrl: string }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructured fixture dependencies.
  fixtureUrl: async ({}, use) => withDashboardFixture(use),
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructured fixture dependencies.
  onboardingFixtureUrl: async ({}, use) =>
    withDashboardFixture(use, 'onboarding'),
});

test.describe.configure({ timeout: 60_000 });

async function routeFixture(page: Page, fixtureUrl: string) {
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
}

test('dashboard reads a committed Sweep and its completed payout from local contracts', async ({
  fixtureUrl,
  page,
  request,
}) => {
  await routeFixture(page, fixtureUrl);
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
  for (const row of [preferred, secondary]) {
    const merchant = row.getByRole('cell').nth(1);
    await expect(merchant).toHaveText(/^0\.000000/);
    await expect(
      merchant.getByText('Coordinator estimate: 0.000000', { exact: true }),
    ).toBeVisible();
  }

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
  const merchant = preferred.getByRole('cell').nth(1);
  await expect(merchant).toHaveText(/^9\.950000/);
  await expect(
    merchant.getByText('Coordinator estimate: 9.950000', { exact: true }),
  ).toBeVisible();
  const maker = source.getByRole('cell').nth(3);
  await expect(maker).toHaveText(/^10\.000000/);
  await expect(
    maker.getByText('Coordinator estimate: 10.000000', { exact: true }),
  ).toBeVisible();
  await expect(
    maker.getByText('0.000000 reserved', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('admitted wallets onboard an empty registry and recover test fee funding in the browser', async ({
  onboardingFixtureUrl: fixtureUrl,
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const release = await request.get(new URL('/deployment', fixtureUrl).href);
  await expect(release).toBeOK();
  const { roles } = (await release.json()) as {
    roles: Record<'merchant' | 'maker' | 'operator', string>;
  };
  const coordinatorId = 5318007;

  await page.addInitScript((lasnaId) => {
    let account = '0x1000000000000000000000000000000000000000';
    let chainId = '0x1';
    let connected = false;
    let rejectSwitch = false;
    const networkIds = new Set(['0x1']);
    const listeners = new Map<string, Set<(value: unknown) => void>>();
    const sent: { chainId: number; hash: string }[] = [];
    const signingRequests: WalletTransaction[] = [];
    function emit(name: string, value: unknown) {
      for (const listener of listeners.get(name) ?? []) listener(value);
    }
    async function rpc<T>(method: string, params: unknown[]): Promise<T> {
      const response = await fetch(`/__integration/rpc/${Number(chainId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const { result, error } = (await response.json()) as {
        result?: T;
        error?: { message: string };
      };
      if (result === undefined) throw new Error(error?.message ?? 'No result');
      return result;
    }
    const provider = {
      on(name: string, listener: (value: unknown) => void) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)?.add(listener);
      },
      removeListener(name: string, listener: (value: unknown) => void) {
        listeners.get(name)?.delete(listener);
      },
      async request({
        method,
        params,
      }: {
        method: string;
        params?: unknown[];
      }) {
        const requested = params?.[0] as { chainId: string } | undefined;
        switch (method) {
          case 'eth_requestAccounts':
            connected = true;
            return [account];
          case 'eth_accounts':
            return connected ? [account] : [];
          case 'eth_chainId':
            return chainId;
          case 'wallet_switchEthereumChain':
            if (rejectSwitch) {
              rejectSwitch = false;
              throw Object.assign(
                new Error('Local wallet declined network switch'),
                {
                  code: 4001,
                },
              );
            }
            if (!requested || !networkIds.has(requested.chainId)) {
              throw Object.assign(new Error('Unknown wallet network'), {
                code: 4902,
              });
            }
            chainId = requested.chainId;
            emit('chainChanged', chainId);
            return null;
          case 'wallet_addEthereumChain':
            if (!requested) throw new Error('Missing chain');
            networkIds.add(requested.chainId);
            return null;
          case 'eth_sendTransaction': {
            const transaction = requested as WalletTransaction;
            signingRequests.push(transaction);
            if (
              !connected ||
              transaction.from.toLowerCase() !== account.toLowerCase() ||
              transaction.chainId !== chainId ||
              chainId === '0x1'
            )
              throw new Error('Wrong account or network');
            if (
              Number(chainId) === lasnaId &&
              (!transaction.gas ||
                !transaction.maxFeePerGas ||
                !transaction.maxPriorityFeePerGas)
            ) {
              const history = await rpc<{ reward: string[][] }>(
                'eth_feeHistory',
                ['0x2', 'latest', [20, 50, 80]],
              );
              if (history.reward.some((row) => row.length === 0))
                throw new Error('Brave fee estimation requires block rewards');
              throw new Error('Lasna signing requires explicit gas and fees');
            }
            const hash = await rpc<string>(method, params ?? []);
            sent.push({ chainId: Number(chainId), hash });
            return hash;
          }
          default:
            throw new Error(`Unexpected injected wallet call ${method}`);
        }
      },
    };
    Object.assign(window, {
      ethereum: provider,
      fixtureWallet: {
        sent,
        signingRequests,
        select(address: string) {
          account = address;
          emit('accountsChanged', [account]);
        },
        rejectNetworkOnce() {
          rejectSwitch = true;
        },
      },
    });
  }, coordinatorId);

  await routeFixture(page, fixtureUrl);
  await page.goto('/integrated-dashboard.html?onboarding');
  const balanceRow = (chainId: number) =>
    page
      .getByRole('table', { name: 'Chain balances' })
      .getByRole('row', { name: new RegExp(`Local chain ${chainId}`) });
  const createVault = (chainId: number) =>
    balanceRow(chainId).getByRole('button', { name: 'Create vault' });
  const walletActivity = () =>
    page.evaluate(
      () =>
        Reflect.get(window, 'fixtureWallet') as {
          sent: { chainId: number; hash: string }[];
          signingRequests: WalletTransaction[];
        },
    );
  const sentTransactions = async () => (await walletActivity()).sent;
  let sentCount = 0;
  const confirmedReceipt = page.getByRole('status').filter({
    hasText: 'Transaction confirmed',
  });
  async function confirm(chainId: number) {
    sentCount++;
    await expect
      .poll(async () => (await sentTransactions()).length)
      .toBe(sentCount);
    const tx = (await sentTransactions()).at(-1)!;
    expect(tx.chainId).toBe(chainId);
    await expect(confirmedReceipt).toBeVisible();
    await expect(confirmedReceipt.getByTitle(tx.hash)).toBeVisible();
    return tx.hash;
  }
  async function relay(hash: string) {
    await expect(
      await request.post(new URL('/relay', fixtureUrl).href, {
        data: JSON.stringify(hash),
        headers: { 'content-type': 'application/json' },
      }),
    ).toBeOK();
    await page.getByRole('button', { name: /Refresh state/ }).click();
  }
  async function selectRole(role: keyof typeof roles) {
    await page.evaluate((address) => {
      (
        Reflect.get(window, 'fixtureWallet') as { select(a: string): void }
      ).select(address);
    }, roles[role]);
  }
  const preferredId = 84532;
  const sourceId = 1301;
  const routeIds = [sourceId, preferredId, 11155111];

  await expect(
    page.getByText('Local Hardhat onboarding', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('0 of 3 ready', { exact: true })).toBeVisible();
  for (const chainId of routeIds)
    await expect(
      balanceRow(chainId).getByText('unregistered', { exact: true }),
    ).toBeVisible();
  await page.getByRole('button', { name: 'Connect wallet' }).click();
  await expect(page.getByText(/admitted participant/)).toBeVisible();
  await expect(createVault(sourceId)).toHaveCount(0);

  await selectRole('merchant');
  await expect(createVault(sourceId)).toBeEnabled();
  await page.evaluate(() => {
    (
      Reflect.get(window, 'fixtureWallet') as { rejectNetworkOnce(): void }
    ).rejectNetworkOnce();
  });
  await createVault(sourceId).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await sentTransactions()).toHaveLength(0);

  for (const role of ['merchant', 'maker'] as const) {
    await selectRole(role);
    for (const chainId of routeIds) {
      await createVault(chainId).click();
      await confirm(chainId);
      await expect(createVault(chainId)).toHaveCount(0);
    }
  }

  for (const [role, chainId, amount, column] of [
    ['merchant', sourceId, '9.99', 1],
    ['maker', preferredId, '9.95', 3],
  ] as const) {
    await selectRole(role);
    await page.getByLabel('Deposit chain').selectOption(String(chainId));
    await page.getByLabel('Deposit amount (USDC)').fill(amount);
    await page
      .getByRole('button', { name: 'Deposit USDC', exact: true })
      .click();
    await confirm(chainId);
    await expect(
      balanceRow(chainId).getByRole('cell').nth(column),
    ).toContainText(`${amount}0000`);
  }

  await selectRole('operator');
  const register = (id: number) =>
    balanceRow(id).getByRole('button', { name: 'Register chain' });
  const lasnaRpcPath = `/__integration/rpc/${coordinatorId}`;
  let failNextEstimate = true;
  await page.route(`**${lasnaRpcPath}`, async (route) => {
    const rpc = route.request().postDataJSON() as {
      method: string;
      id: number;
    };
    if (failNextEstimate && rpc.method === 'eth_estimateGas') {
      failNextEstimate = false;
      await route.fulfill({
        json: {
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32000, message: 'Local Lasna estimate failed' },
        },
      });
      return;
    }
    await route.fallback();
  });
  await register(sourceId).click();
  await expect(page.getByRole('alert')).toContainText(
    'Local Lasna estimate failed',
  );
  expect((await walletActivity()).signingRequests).toHaveLength(sentCount);

  const fixtureLasnaRpc = new URL(`/rpc/${coordinatorId}`, fixtureUrl).href;
  const [latestBlock, feeHistory] = await Promise.all([
    request.post(fixtureLasnaRpc, {
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getBlockByNumber',
        params: ['latest', false],
      },
    }),
    request.post(fixtureLasnaRpc, {
      data: {
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_feeHistory',
        params: ['0x2', 'latest', [20, 50, 80]],
      },
    }),
  ]);
  await expect(latestBlock).toBeOK();
  await expect(feeHistory).toBeOK();
  expect(await feeHistory.json()).toMatchObject({
    result: { reward: [[], []] },
  });
  const {
    result: { baseFeePerGas },
  } = (await latestBlock.json()) as {
    result: { baseFeePerGas: string };
  };
  for (const chainId of routeIds) {
    const [estimate] = await Promise.all([
      chainId === sourceId
        ? page.waitForResponse(
            (response) =>
              response.url().endsWith(lasnaRpcPath) &&
              response.request().postDataJSON()?.method === 'eth_estimateGas',
          )
        : undefined,
      register(chainId).click(),
    ]);
    const hash = await confirm(coordinatorId);
    if (estimate) {
      const {
        params: [transaction],
      } = estimate.request().postDataJSON() as {
        params: [Pick<WalletTransaction, 'from' | 'to' | 'data' | 'value'>];
      };
      const { result: gas } = (await estimate.json()) as { result: string };
      expect((await walletActivity()).signingRequests.at(-1)).toMatchObject({
        from: transaction.from,
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
        gas,
        maxFeePerGas: `0x${(2n * BigInt(baseFeePerGas) + 1n).toString(16)}`,
        maxPriorityFeePerGas: '0x1',
      });
    }
    await expect(
      balanceRow(chainId).getByText(/waiting for authenticated snapshots/i),
    ).toBeVisible();
    await expect(
      balanceRow(chainId).getByText('ready', { exact: true }),
    ).toHaveCount(0);
    await relay(hash);
    await expect(
      balanceRow(chainId).getByText('ready', { exact: true }),
    ).toBeVisible();
  }
  await expect(
    balanceRow(sourceId).getByText(/Coordinator estimate:\s*9\.990000/),
  ).toBeVisible();
  await expect(
    balanceRow(preferredId).getByText(/Coordinator estimate:\s*9\.950000/),
  ).toBeVisible();

  await selectRole('merchant');
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await page.getByLabel('Preferred chain').selectOption(String(preferredId));
  await page.getByLabel('Gross lot (USDC)').fill('10');
  await page.getByLabel('Sweep threshold (USDC)').fill('10');
  for (const chainId of routeIds) {
    await page.getByLabel(`Accept payments on Local chain ${chainId}`).check();
    await page.getByLabel(`Enable Sweep on Local chain ${chainId}`).check();
  }
  await page.getByRole('button', { name: /Save policy/ }).click();
  const policyHash = await confirm(coordinatorId);
  const resume = page.getByRole('button', { name: 'Resume sweep' });
  await expect(resume).toBeDisabled();
  const openPaymentExport = () =>
    page.getByRole('button', { name: 'Export & history', exact: true }).click();
  await openPaymentExport();
  const paymentExport = page.getByLabel('Payment configuration');
  await expect(paymentExport).toHaveValue(/"accepts": \[\]/);
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await relay(policyHash);
  await resume.click();
  await confirm(coordinatorId);
  await expect(page.getByText('Sweep running', { exact: true })).toBeVisible();
  expect(await sentTransactions()).toHaveLength(13);
  await openPaymentExport();
  const paymentOptions = (
    JSON.parse(await paymentExport.inputValue()) as {
      accepts: { network: string; amount: string }[];
    }
  ).accepts;
  expect(paymentOptions.map(({ network }) => network).sort()).toEqual(
    routeIds.map((id) => `eip155:${id}`).sort(),
  );
  expect(paymentOptions.every(({ amount }) => amount === '10000')).toBe(true);

  await expect(await request.post(new URL('/debt', fixtureUrl).href)).toBeOK();
  await selectRole('operator');
  await page.getByRole('button', { name: 'Recovery', exact: true }).click();
  await page.getByRole('button', { name: /Refresh state/ }).click();
  const fundingRow = (chainId: number) =>
    page.getByRole('row', {
      name: new RegExp(`Local chain ${chainId}`),
    });
  const coverFromContract = (id: number) =>
    fundingRow(id).getByRole('button', { name: /Pay from contract balance/ });
  const debt = (id: number) => fundingRow(id).getByRole('cell').nth(4);
  await expect(coverFromContract(sourceId)).toBeDisabled();
  await expect(debt(sourceId)).toHaveText('0.01 ETH');
  await coverFromContract(preferredId).click();
  await confirm(preferredId);
  await expect(confirmedReceipt).toContainText('Debt before signing 0.01 ETH');
  await expect(debt(preferredId)).toHaveText('0 ETH');
  await expect(fundingRow(preferredId).getByRole('cell').nth(2)).toHaveText(
    '0.01 ETH',
  );
  await fundingRow(sourceId)
    .getByRole('button', { name: /Pay from wallet/ })
    .click();
  await confirm(sourceId);
  await expect(confirmedReceipt).toContainText('0.01 ETH');
  await expect(debt(sourceId)).toHaveText('0 ETH');

  await page.getByLabel('Funding network').selectOption(String(coordinatorId));
  await page.getByLabel('Funding amount').fill('0.2');
  await page.getByRole('button', { name: 'Top up reserve' }).click();
  await confirm(coordinatorId);
  await expect(confirmedReceipt).toContainText('0.2 ETH');
  await expect(confirmedReceipt).toContainText('Local chain 5318007');
  await expect(confirmedReceipt).toContainText('Target');
  await expect(fundingRow(coordinatorId).getByRole('cell').nth(3)).toHaveText(
    '0.2 ETH',
  );
});
