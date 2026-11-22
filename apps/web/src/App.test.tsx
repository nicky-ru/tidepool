// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import {
  MockTreasuryAdapter,
  fixture,
  address,
  type FixtureName,
} from '@reactive402/testkit';
import { Dashboard } from './App.js';

afterEach(cleanup);
Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (media: string) => ({
    media,
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});
function setup(
  name: FixtureName = 'waiting',
  admitted = true,
  configure?: (snapshot: ReturnType<typeof fixture>) => void,
) {
  const s = fixture(name);
  configure?.(s);
  const adapter = new MockTreasuryAdapter(s, () => 1000);
  render(
    <Dashboard
      adapter={adapter}
      account={admitted ? s.config.merchant : address(999)}
      connect={() => undefined}
      now={() => 1000}
    />,
  );
  return { s, adapter };
}
async function navigate(name: string) {
  await screen.findByRole('heading', {
    name: 'Treasury overview',
  });
  fireEvent.click(screen.getByRole('button', { name }));
}
describe('treasury permissions and exact state', () => {
  test('distinguishes exact balances, unknown values and maker ownership', async () => {
    const s = fixture();
    s.balances[1]!.merchant = { kind: 'unavailable', reason: 'RPC down' };
    const adapter = new MockTreasuryAdapter(s);
    render(
      <Dashboard
        adapter={adapter}
        account={s.config.merchant}
        connect={() => undefined}
        now={() => 1000}
      />,
    );
    expect(await screen.findByText('Partially unavailable')).toBeVisible();
    expect(screen.getAllByText('9.990000').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Merchant vault withdrawals draw from free USDC/),
    ).toBeVisible();
  });
  test('withdrawal uses the local reservation when coordinator accounting differs', async () => {
    const { adapter } = setup('waiting', true, (s) => {
      const balance = s.balances.find((entry) => entry.chainId === 1301)!;
      balance.merchantReserved = 0n;
      balance.actualMerchantReserved = { kind: 'known', value: 9_000_000n };
    });
    const submit = vi.spyOn(adapter, 'submit');
    const row = await screen.findByRole('row', { name: /Unichain Sepolia/ });
    expect(within(row).getByText('0.990000')).toBeVisible();
    expect(within(row).getByText('9.000000 reserved')).toBeVisible();

    fireEvent.change(screen.getByLabelText('Withdrawal chain'), {
      target: { value: '1301' },
    });
    fireEvent.change(screen.getByLabelText('Recipient address'), {
      target: { value: address(777) },
    });
    fireEvent.change(screen.getByLabelText('Amount (USDC)'), {
      target: { value: '1.000000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw free USDC' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'exceeds known free balance',
    );
    expect(submit).not.toHaveBeenCalled();
  });
  test('committed delivery has no cancellation or timeout refund control', async () => {
    setup('committed');
    await navigate('Settlement');
    expect(screen.getByText(/Commit is irrevocable/)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /expire|cancel/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Retry decision delivery' }),
    ).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: /claim/i }),
    ).not.toBeInTheDocument();
  });
  test('unadmitted wallet cannot mutate the treasury', async () => {
    setup('claimable', false);
    await navigate('Settlement');
    expect(
      screen.getByRole('button', { name: 'Claim preferred entitlement' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Retry decision delivery' }),
    ).toBeDisabled();
    expect(screen.getByText(/not an admitted participant/)).toBeVisible();
  });
  test('claim consumes only an existing fixed entitlement and completes history', async () => {
    const { s } = setup('claimable');
    await navigate('Settlement');
    fireEvent.click(
      screen.getByRole('button', { name: 'Claim preferred entitlement' }),
    );
    expect(
      await screen.findByRole('heading', { name: 'No active settlement' }),
    ).toBeVisible();
    expect(s.balances[0]!.merchant).toEqual({
      kind: 'known',
      value: 9_950_000n,
    });
    expect(s.balances[0]!.makerReserved).toBe(0n);
    expect(s.history).toHaveLength(1);
  });
  test('withdrawal validates exact precision and blocks reserved funds before submission', async () => {
    const { adapter } = setup('committed');
    const submit = vi.spyOn(adapter, 'submit');
    await screen.findByRole('heading', {
      name: 'Treasury overview',
    });
    fireEvent.change(screen.getByLabelText('Withdrawal chain'), {
      target: { value: '1301' },
    });
    fireEvent.change(screen.getByLabelText('Recipient address'), {
      target: { value: address(777) },
    });
    fireEvent.change(screen.getByLabelText('Amount (USDC)'), {
      target: { value: '0.0000001' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw free USDC' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid USDC');
    fireEvent.change(screen.getByLabelText('Amount (USDC)'), {
      target: { value: '0.010000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw free USDC' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'exceeds known free balance',
    );
    expect(submit).not.toHaveBeenCalled();
  });
});
describe('configuration and recovery', () => {
  test('pause preserves acceptance; validation prevents bad policy and acceptance stays separate from sweep', async () => {
    const { s, adapter } = setup();
    const submit = vi.spyOn(adapter, 'submit');
    await navigate('Configuration');
    expect(screen.getByLabelText('Gross lot (USDC)')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause sweep' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Gross lot (USDC)')).toBeEnabled(),
    );
    expect(s.config.chains.every((c) => c.acceptedForPayments)).toBe(true);
    fireEvent.change(screen.getByLabelText('Sweep threshold (USDC)'), {
      target: { value: '9.000000' },
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save policy & require reconciliation',
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'threshold >= lot',
    );
    expect(submit).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Sweep threshold (USDC)'), {
      target: { value: '20.000000' },
    });
    fireEvent.click(
      screen.getByLabelText('Accept payments on Unichain Sepolia'),
    );
    expect(
      screen.getByLabelText('Enable Sweep on Unichain Sepolia'),
    ).toBeChecked();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save policy & require reconciliation',
      }),
    );
    await waitFor(() => expect(s.config.revision).toBe(2n));
    expect(s.config.chains[2]!.acceptedForPayments).toBe(false);
    expect(s.config.chains[2]!.enabledForSweep).toBe(true);
    expect(screen.getByRole('button', { name: 'Resume sweep' })).toBeDisabled();
  });
  test('active match blocks editing even while paused', async () => {
    setup('preparing');
    await navigate('Configuration');
    fireEvent.click(screen.getByRole('button', { name: 'Pause sweep' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Resume sweep' }),
      ).toBeVisible(),
    );
    expect(screen.getByLabelText('Gross lot (USDC)')).toBeDisabled();
    expect(screen.getByText(/unresolved match locks policy/)).toBeVisible();
  });
  test('depleted preferred inventory becomes eligible after a simulated inventory update', async () => {
    const { s } = setup('depleted');
    expect(
      await screen.findByRole('heading', {
        name: 'Waiting for maker liquidity',
      }),
    ).toBeVisible();
    s.balances[0]!.maker = { kind: 'known', value: 20_000_000n };
    fireEvent.click(screen.getByRole('button', { name: /Refresh state/ }));
    expect(
      await screen.findByRole('heading', {
        name: 'Watching for eligible proceeds',
      }),
    ).toBeVisible();
  });
  test('recovery clearly separates fee reserves, debt and receipt reconciliation', async () => {
    setup('reconciliation');
    await navigate('Recovery');
    expect(
      screen.getByRole('heading', { name: 'Restore delivery' }),
    ).toBeVisible();
    expect(
      screen.getByRole('heading', { name: 'Recover a local payout' }),
    ).toBeVisible();
    expect(
      screen.getByRole('heading', { name: 'Recover accounting' }),
    ).toBeVisible();
    const base = screen.getByRole('row', { name: /Base Sepolia/ });
    expect(
      within(base).getByRole('button', { name: 'Pay from wallet' }),
    ).toBeDisabled();
    expect(
      within(base).getByRole('button', { name: 'Pay from contract balance' }),
    ).toBeDisabled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Reconcile Unichain Sepolia' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'Transaction confirmed',
      ),
    );
  });
  test('onboarding creation is gated and simulated readiness is explicit', async () => {
    const { s } = setup('onboarding');
    await screen.findByRole('heading', {
      name: 'Treasury overview',
    });
    const row = screen
      .getByText('Unichain Sepolia', { selector: 'strong' })
      .closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Create vault' }));
    await waitFor(() => expect(s.config.chains[2]!.readiness).toBe('READY'));
    expect(screen.getByText('Simulated treasury')).toBeVisible();
  });
});
describe('exports', () => {
  test('exports explicit atomic routes while paused and copies versioned configuration', async () => {
    const { s } = setup();
    s.config.paused = true;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    await navigate('Export & history');
    const data = JSON.parse(
      (screen.getByLabelText('Payment configuration') as HTMLTextAreaElement)
        .value,
    ) as { revision: string; accepts: { amount: string; payTo: string }[] };
    expect(data.revision).toBe('1');
    expect(data.accepts).toHaveLength(6);
    expect(data.accepts.every((a) => a.amount === '10000')).toBe(true);
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy payment configuration' }),
    );
    expect(
      await screen.findByRole('button', { name: 'Copied configuration' }),
    ).toBeVisible();
    expect(writeText).toHaveBeenCalledOnce();
  });
  test('a clipboard failure leaves the configuration available for manual copy', async () => {
    setup();
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Clipboard denied'))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    await navigate('Export & history');
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy payment configuration' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Clipboard unavailable',
    );
    expect(screen.getByLabelText('Payment configuration')).toBeVisible();
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy payment configuration' }),
    );
    expect(
      await screen.findByRole('button', { name: 'Copied configuration' }),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  test('stale configuration fails closed rather than exporting empty payment options', async () => {
    setup('stale');
    await navigate('Export & history');
    expect(
      screen.queryByLabelText('Payment configuration'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Copy payment configuration' }),
    ).not.toBeInTheDocument();
    expect(
      screen
        .getAllByRole('alert')
        .some((e) => e.textContent?.includes('stale')),
    ).toBe(true);
  });
});
