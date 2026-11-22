import { useState, type FormEvent } from 'react';
import { parseEther, type Chain } from 'viem';
import type {
  Address,
  FundingBalances,
  TreasurySnapshot,
} from '@reactive402/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  errorText,
  ExplorerReference,
  GasFaucet,
  known,
  type Send,
} from './dashboard-details.js';

type FundingTarget = {
  chainId: number;
  name: string;
  currency: string;
  address: Address;
  explorer: string | undefined;
  balances: FundingBalances | undefined;
};

export function Recovery({
  snapshot: s,
  networks,
  walletBalancesCurrent,
  enabled,
  canFund,
  act,
  onError,
}: {
  snapshot: TreasurySnapshot;
  networks: ReadonlyMap<number, Chain> | undefined;
  walletBalancesCurrent: boolean;
  enabled: boolean;
  canFund: boolean;
  act: Send;
  onError: (message: string) => void;
}) {
  const coordinatorNetwork = networks?.get(s.config.coordinatorChainId);
  const targets: FundingTarget[] = s.config.chains.map((c) => ({
    chainId: c.chainId,
    name: c.name,
    currency: networks?.get(c.chainId)?.nativeCurrency.symbol ?? 'ETH',
    address: c.router,
    explorer: c.explorer,
    balances: s.balances.find((b) => b.chainId === c.chainId),
  }));
  if (s.coordinatorFunding || coordinatorNetwork) {
    targets.unshift({
      chainId: s.config.coordinatorChainId,
      name: coordinatorNetwork?.name ?? 'Lasna',
      currency: coordinatorNetwork?.nativeCurrency.symbol ?? 'lREACT',
      address: s.config.coordinator,
      explorer: coordinatorNetwork?.blockExplorers?.default.url,
      balances: s.coordinatorFunding,
    });
  }
  return (
    <>
      <Card className="panel">
        <h2>Restore delivery</h2>
        <p>
          Wallet deposits settle provider debt first and credit the remainder to
          the fee reserve. Paying from a contract requires enough native
          currency on that contract to cover the debt.
        </p>
        <Table aria-label="Automation funding" className="balances-table">
          <TableHeader>
            <TableRow>
              <TableHead>Network / target</TableHead>
              <TableHead>Wallet gas</TableHead>
              <TableHead>Contract native balance</TableHead>
              <TableHead>Fee reserve</TableHead>
              <TableHead>Debt</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {targets.map(
              ({ chainId, name, currency, address, explorer, balances }) => {
                const wallet = walletBalancesCurrent
                  ? balances?.walletNative
                  : undefined;
                const debt =
                  balances?.debt.kind === 'known' ? balances.debt.value : 0n;
                const native =
                  balances?.native.kind === 'known'
                    ? balances.native.value
                    : 0n;
                return (
                  <TableRow key={chainId}>
                    <TableCell className="font-medium">
                      {name}
                      <small>
                        <ExplorerReference
                          explorer={explorer}
                          path="address"
                          value={address}
                        />
                      </small>
                    </TableCell>
                    <TableCell className="money">
                      {known(wallet, currency)}
                      {wallet?.kind === 'known' && wallet.value === 0n && (
                        <small className="warning">
                          Gas required · <GasFaucet chainId={chainId} />
                        </small>
                      )}
                    </TableCell>
                    <TableCell className="money">
                      {known(balances?.native, currency)}
                    </TableCell>
                    <TableCell className="money">
                      {known(balances?.feeReserve, currency)}
                    </TableCell>
                    <TableCell className="money">
                      {known(balances?.debt, currency)}
                    </TableCell>
                    <TableCell>
                      <div className="action-row">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            !canFund ||
                            debt === 0n ||
                            (wallet?.kind === 'known' && wallet.value <= debt)
                          }
                          onClick={() =>
                            void act({
                              kind: 'fundFees',
                              chainId,
                              amount: debt,
                            })
                          }
                        >
                          Pay from wallet
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            !canFund ||
                            debt === 0n ||
                            native < debt ||
                            (wallet?.kind === 'known' && wallet.value === 0n)
                          }
                          onClick={() =>
                            void act({ kind: 'coverDebt', chainId })
                          }
                        >
                          Pay from contract balance
                        </Button>
                      </div>
                      {debt > 0n && native < debt && (
                        <small>Contract balance is below the debt.</small>
                      )}
                      {debt > 0n &&
                        wallet?.kind === 'known' &&
                        wallet.value <= debt && (
                          <small>
                            Wallet needs funds for the debt and transaction gas.{' '}
                            <GasFaucet chainId={chainId} />
                          </small>
                        )}
                    </TableCell>
                  </TableRow>
                );
              },
            )}
          </TableBody>
        </Table>
        <ReserveTopUp
          targets={targets}
          enabled={canFund}
          walletBalancesCurrent={walletBalancesCurrent}
          act={act}
          onError={onError}
        />
      </Card>
      <Card className="panel">
        <h2>Recover a local payout</h2>
        <p>Claim a committed unpaid entitlement from Settlement.</p>
      </Card>
      <Card className="panel">
        <h2>Recover accounting</h2>
        <p>Request an authenticated balance report for the affected chain.</p>
        <div className="action-row">
          {s.config.chains.map((c) => (
            <Button
              key={c.chainId}
              variant="outline"
              disabled={!enabled || c.readiness === 'UNREGISTERED'}
              onClick={() =>
                void act({ kind: 'reconcile', chainId: c.chainId })
              }
            >
              Reconcile {c.name}
            </Button>
          ))}
        </div>
      </Card>
    </>
  );
}

function ReserveTopUp({
  targets,
  enabled,
  walletBalancesCurrent,
  act,
  onError,
}: {
  targets: readonly FundingTarget[];
  enabled: boolean;
  walletBalancesCurrent: boolean;
  act: Send;
  onError: (message: string) => void;
}) {
  const [selected, setSelected] = useState<number>();
  const [amount, setAmount] = useState('');
  const target = targets.find((t) => t.chainId === selected) ?? targets[0];
  if (!target) return null;
  const wallet = walletBalancesCurrent
    ? target.balances?.walletNative
    : undefined;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    try {
      if (!/^(0|[1-9]\d*)(\.\d{1,18})?$/.test(amount))
        throw new Error(
          'Enter a native currency amount with at most 18 decimals.',
        );
      const value = parseEther(amount);
      if (value <= 0n || value >= 2n ** 256n)
        throw new Error('Enter a positive funding amount within uint256.');
      if (wallet?.kind === 'known' && value >= wallet.value)
        throw new Error(
          'The wallet needs enough native currency for funding and transaction gas.',
        );
      void act({ kind: 'fundFees', chainId: target.chainId, amount: value });
    } catch (error) {
      onError(errorText(error));
    }
  };
  return (
    <form className="withdrawal-form" onSubmit={onSubmit}>
      <label>
        Funding network
        <NativeSelect
          value={target.chainId}
          onChange={(event) => setSelected(Number(event.target.value))}
        >
          {targets.map((t) => (
            <option key={t.chainId} value={t.chainId}>
              {t.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label>
        Funding amount ({target.currency})
        <Input
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          inputMode="decimal"
          placeholder="0.0"
        />
      </label>
      <div className="funding-target">
        <p>
          Target{' '}
          <ExplorerReference
            explorer={target.explorer}
            path="address"
            value={target.address}
          />
        </p>
        <p>Wallet gas {known(wallet, target.currency)}</p>
      </div>
      <Button
        type="submit"
        disabled={!enabled || (wallet?.kind === 'known' && wallet.value === 0n)}
      >
        Top up reserve
      </Button>
    </form>
  );
}
