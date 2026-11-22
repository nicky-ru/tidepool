import { useState, type FormEvent } from 'react';
import { isAddress, zeroAddress } from 'viem';
import {
  formatUsdc,
  parseUsdc,
  type TreasurySnapshot,
} from '@reactive402/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import {
  errorText,
  ExplorerReference,
  free,
  known,
  vaultReservation,
  type Send,
} from './dashboard-details.js';

export function Deposit({
  snapshot: { config, balances },
  enabled,
  owner,
  walletBalancesCurrent,
  submit,
  onError,
}: {
  snapshot: TreasurySnapshot;
  enabled: boolean;
  owner: 'merchant' | 'maker';
  walletBalancesCurrent: boolean;
  submit: Send;
  onError: (e: string) => void;
}) {
  const [selected, setSelected] = useState(config.preferredChainId);
  const [amount, setAmount] = useState('');
  const vaultKey = owner === 'merchant' ? 'merchantVault' : 'makerVault';
  const chains = config.chains.filter((c) => c[vaultKey] !== zeroAddress);
  const chain = chains.find((c) => c.chainId === selected) ?? chains[0];
  const wallet = walletBalancesCurrent
    ? balances.find((b) => b.chainId === chain?.chainId)
    : undefined;
  const usdc = wallet?.walletUsdc;
  const gas = wallet?.walletNative;
  let shortfall = 0n;
  try {
    if (usdc?.kind === 'known') shortfall = free(parseUsdc(amount), usdc.value);
  } catch {
    // Submit reports malformed or out-of-range values.
  }
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!chain) return;
    try {
      const value = parseUsdc(amount);
      if (value === 0n) throw new Error('Deposit must be positive.');
      if (shortfall > 0n)
        throw new Error('Deposit exceeds the connected wallet’s USDC balance.');
      void submit({ kind: 'deposit', chainId: chain.chainId, amount: value });
    } catch (error) {
      onError(errorText(error));
    }
  };
  if (!chain) return <p>Create your first vault to deposit USDC.</p>;
  return (
    <form className="withdrawal-form" onSubmit={onSubmit}>
      <label>
        Deposit chain
        <NativeSelect
          value={chain.chainId}
          onChange={(e) => setSelected(Number(e.target.value))}
        >
          {chains.map((c) => (
            <option key={c.chainId} value={c.chainId}>
              {c.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label>
        Deposit amount (USDC)
        <Input
          inputMode="decimal"
          placeholder="0.000000"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <div className="funding-target">
        <p>
          {owner === 'merchant' ? 'Merchant' : 'Maker'} vault{' '}
          <ExplorerReference
            explorer={chain.explorer}
            path="address"
            value={chain[vaultKey]}
          />
        </p>
        <p>Wallet balance {known(usdc)} USDC</p>
      </div>
      <Button
        type="submit"
        disabled={!enabled || (gas?.kind === 'known' && gas.value === 0n)}
      >
        Deposit USDC
      </Button>
      <p className="form-note">
        {shortfall > 0n && <span>{formatUsdc(shortfall)} USDC needed. </span>}
        <a
          className="faucet-link"
          href="https://faucet.circle.com/"
          target="_blank"
          rel="noreferrer"
        >
          Circle USDC faucet
        </a>
      </p>
    </form>
  );
}

export function Withdrawal({
  snapshot: s,
  owner,
  enabled,
  submit,
  onError,
}: {
  snapshot: TreasurySnapshot;
  owner: 'merchant' | 'maker';
  enabled: boolean;
  submit: Send;
  onError: (e: string) => void;
}) {
  const [selected, setChain] = useState(s.config.preferredChainId);
  const chain = s.config.chains.some((c) => c.chainId === selected)
    ? selected
    : (s.config.chains[0]?.chainId ?? 0);
  const [amount, setAmount] = useState('');
  const [recipient, setRecipient] = useState('');
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    try {
      const value = parseUsdc(amount);
      if (!isAddress(recipient) || recipient === zeroAddress)
        throw new Error('Enter a valid recipient address.');
      const b = s.balances.find((b) => b.chainId === chain);
      const reservation = vaultReservation(s.mode, b, owner);
      const inventory = b?.[owner];
      if (
        inventory?.kind !== 'known' ||
        reservation?.kind !== 'known' ||
        value > free(inventory.value, reservation.value)
      )
        throw new Error('Withdrawal exceeds known free balance.');
      if (value === 0n) throw new Error('Withdrawal must be positive.');
      void submit({
        kind: 'withdraw',
        chainId: chain,
        recipient,
        amount: value,
      });
    } catch (err) {
      onError(errorText(err));
    }
  };
  return (
    <form className="withdrawal-form" onSubmit={onSubmit}>
      <label>
        Withdrawal chain
        <NativeSelect
          value={chain}
          onChange={(e) => setChain(Number(e.target.value))}
        >
          {s.config.chains.map((c) => (
            <option key={c.chainId} value={c.chainId}>
              {c.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label>
        Amount (USDC)
        <Input
          inputMode="decimal"
          placeholder="0.000000"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label className="recipient-field">
        Recipient address
        <Input
          placeholder="0x…"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
        />
      </label>
      <Button type="submit" disabled={!enabled}>
        Withdraw free USDC
      </Button>
      <p className="form-note">
        {owner === 'merchant' ? 'Merchant' : 'Maker'} vault withdrawals draw
        from free USDC.
      </p>
    </form>
  );
}
