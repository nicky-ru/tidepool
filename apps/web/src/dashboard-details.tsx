import { formatEther } from 'viem';
import {
  formatUsdc,
  type ChainBalances,
  type Observed,
  type TreasuryAction,
  type TreasurySnapshot,
} from '@reactive402/shared';

export type Send = (action: TreasuryAction) => Promise<void>;

export const short = (value: string) =>
  `${value.slice(0, 6)}…${value.slice(-4)}`;
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'Request failed';
export const known = (
  value: Observed<bigint> | undefined,
  currency?: string,
) =>
  value?.kind === 'known'
    ? currency
      ? `${formatEther(value.value)} ${currency}`
      : formatUsdc(value.value)
    : value?.kind === 'pending'
      ? 'Pending'
      : 'Unavailable';
export const free = (balance: bigint, reserved: bigint) =>
  balance > reserved ? balance - reserved : 0n;
export function vaultReservation(
  mode: TreasurySnapshot['mode'],
  balance: ChainBalances | undefined,
  owner: 'merchant' | 'maker',
): Observed<bigint> | undefined {
  if (!balance) return undefined;
  const actual =
    owner === 'merchant'
      ? balance.actualMerchantReserved
      : balance.actualMakerReserved;
  if (actual || mode === 'live') return actual;
  return {
    kind: 'known',
    value:
      owner === 'merchant' ? balance.merchantReserved : balance.makerReserved,
  };
}
const gasFaucets: Readonly<Record<number, string>> = {
  5318007: 'https://dev.reactive.network/reactive-mainnet#get-testnet-react',
  84532: 'https://docs.base.org/get-started/get-funds',
  11155111: 'https://ethereum.org/developers/docs/networks/#sepolia',
  1301: 'https://developers.uniswap.org/docs/unichain/tools/faucets',
};

export function GasFaucet({ chainId }: { chainId: number }) {
  const href = gasFaucets[chainId];
  return (
    href && (
      <a className="faucet-link" href={href} target="_blank" rel="noreferrer">
        Gas faucets
      </a>
    )
  );
}

export function ExplorerReference({
  explorer,
  path,
  value,
}: {
  explorer?: string | undefined;
  path: 'address' | 'tx';
  value: string;
}) {
  return explorer ? (
    <a
      className="faucet-link mono"
      href={`${explorer.replace(/\/$/, '')}/${path}/${value}`}
      title={value}
      target="_blank"
      rel="noreferrer"
    >
      {short(value)}
    </a>
  ) : (
    <span className="mono" title={value}>
      {short(value)}
    </span>
  );
}
