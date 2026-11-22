import {
  encodeAbiParameters,
  keccak256,
  isAddress,
  zeroAddress,
  stringToHex,
  type Address,
  type Hex,
} from 'viem';
import { abis } from './abis.js';
export type { Address, Hex } from 'viem';
export const SPREAD = 50_000n;
export const MIN_LOT = 5_000_000n;
export const PURCHASE_AMOUNT = 10_000n;
export const CONFIG_MAX_AGE_MS = 30_000;
export const LegState = {
  UNKNOWN: 0,
  PREPARED: 1,
  REJECTED: 2,
  CANCELLED: 3,
  COMMITTED_UNPAID: 4,
  PAID: 5,
} as const;
export type LegStateName = keyof typeof LegState;
export type MatchState =
  'PREPARING' | 'COMMITTED' | 'CANCELLING' | 'COMPLETED' | 'CANCELLED';
export type Readiness =
  | 'UNREGISTERED'
  | 'SUBSCRIBING'
  | 'INITIALIZING'
  | 'READY'
  | 'NEEDS_RECONCILIATION';
export type Observed<T> =
  | { kind: 'known'; value: T }
  | { kind: 'pending' | 'unavailable'; reason: string };
export interface ChainConfig {
  chainId: number;
  name: string;
  network: `eip155:${number}`;
  token: Address;
  decimals: 6;
  tokenName: string;
  tokenVersion: string;
  router: Address;
  merchantVault: Address;
  makerVault: Address;
  callbackProxy: Address;
  explorer: string;
  startBlock: bigint;
  readiness: Readiness;
  acceptedForPayments: boolean;
  enabledForSweep: boolean;
}
export interface TreasuryConfig {
  revision: bigint;
  fetchedAt: number;
  paused: boolean;
  preferredChainId: number;
  gross: bigint;
  threshold: bigint;
  merchant: Address;
  maker: Address;
  operator: Address;
  coordinator: Address;
  coordinatorChainId: number;
  chains: ChainConfig[];
}
export interface FundingBalances {
  native: Observed<bigint>;
  feeReserve: Observed<bigint>;
  debt: Observed<bigint>;
  walletNative?: Observed<bigint>;
}
export interface ChainBalances extends FundingBalances {
  walletUsdc?: Observed<bigint>;
  actualMakerReserved?: Observed<bigint>;
  actualMerchantReserved?: Observed<bigint>;
  observedMerchant?: Observed<bigint>;
  observedMaker?: Observed<bigint>;
  chainId: number;
  merchant: Observed<bigint>;
  maker: Observed<bigint>;
  merchantReserved: bigint;
  makerReserved: bigint;
}
export interface MatchTerms {
  coordinatorChainId: bigint;
  coordinator: Address;
  nonce: bigint;
  revision: bigint;
  sourceChainId: bigint;
  destinationChainId: bigint;
  sourceRouter: Address;
  destinationRouter: Address;
  sourceToken: Address;
  destinationToken: Address;
  sourceMerchant: Address;
  sourceMaker: Address;
  destinationMerchant: Address;
  destinationMaker: Address;
  gross: bigint;
  net: bigint;
  spread: bigint;
  deadline: bigint;
}
export interface MatchView {
  id: Hex;
  terms: MatchTerms;
  state: MatchState;
  decision: 'NONE' | 'COMMIT' | 'CANCEL';
  source: LegStateName;
  destination: LegStateName;
  stalled: boolean;
  transactions: { chainId: number; hash: Hex; phase: string }[];
}
export interface TreasurySnapshot {
  coordinatorFunding?: FundingBalances;
  walletAccount?: Address;
  historyStatus?: Observed<'recent-window'>;
  config: TreasuryConfig;
  balances: ChainBalances[];
  current: MatchView | null;
  history: MatchView[];
  mode: 'simulation' | 'live';
}
export type TreasuryAction =
  | { kind: 'createVault' | 'registerChain'; chainId: number }
  | { kind: 'pause' | 'resume' | 'expire' | 'retryDecision' | 'requestStatus' }
  | { kind: 'reconcile' | 'coverDebt'; chainId: number }
  | { kind: 'fundFees'; chainId: number; amount: bigint }
  | { kind: 'deposit'; chainId: number; amount: bigint }
  | { kind: 'claim'; chainId: number; matchId: Hex }
  | { kind: 'withdraw'; chainId: number; recipient: Address; amount: bigint }
  | {
      kind: 'configure';
      preferredChainId: number;
      gross: bigint;
      threshold: bigint;
      accepted: number[];
      sweepEnabled: number[];
    };
export interface TransactionRef {
  chainId: number;
  hash: Hex;
  target?: Address;
  amount?: bigint;
}
export interface TreasuryAdapter {
  read(): Promise<TreasurySnapshot>;
  submit(action: TreasuryAction, account: Address): Promise<TransactionRef>;
  receipt(
    tx: TransactionRef,
  ): Promise<'pending' | 'confirmed' | 'reverted' | 'unavailable'>;
  history(
    cursor: number,
    limit: number,
  ): Promise<{ items: MatchView[]; next: number | null }>;
}
export function formatUsdc(amount: bigint): string {
  if (amount < 0n) throw new Error('Negative USDC');
  return `${amount / 1_000_000n}.${(amount % 1_000_000n).toString().padStart(6, '0')}`;
}
export function validatePolicy(gross: bigint, threshold: bigint): void {
  if (gross < MIN_LOT || threshold < gross || threshold >= 2n ** 256n)
    throw new Error('Require threshold >= lot >= 5 USDC within uint256');
}
export function validateConfig(config: TreasuryConfig): void {
  validatePolicy(config.gross, config.threshold);
  if (!Number.isFinite(config.fetchedAt))
    throw new Error('Invalid freshness timestamp');
  for (const a of [
    config.merchant,
    config.maker,
    config.operator,
    config.coordinator,
  ])
    if (!isAddress(a) || a === zeroAddress)
      throw new Error('Invalid role address');
  if (
    config.merchant.toLowerCase() === config.maker.toLowerCase() ||
    config.chains.length > 8 ||
    !config.chains.length
  )
    throw new Error('Invalid roles/registry');
  const ids = config.chains.map((c) => c.chainId);
  if (
    new Set(ids).size !== ids.length ||
    !ids.includes(config.preferredChainId)
  )
    throw new Error('Invalid chains');
  for (const c of config.chains) {
    for (const a of [c.token, c.router, c.callbackProxy])
      if (!isAddress(a) || a === zeroAddress)
        throw new Error('Invalid route address');
    for (const a of [c.merchantVault, c.makerVault])
      if (!isAddress(a) || (c.readiness === 'READY' && a === zeroAddress))
        throw new Error('Invalid vault identity');
    if (
      !Number.isSafeInteger(c.chainId) ||
      c.chainId <= 0 ||
      c.network !== `eip155:${c.chainId}` ||
      c.decimals !== 6 ||
      !c.tokenName ||
      !c.tokenVersion
    )
      throw new Error('Invalid chain metadata');
  }
}
export function selectSource(
  config: TreasuryConfig,
  balances: ChainBalances[],
  suppressed: ReadonlySet<number> = new Set(),
): number | null {
  validateConfig(config);
  if (config.paused) return null;
  const preferred = config.chains.find(
    (c) => c.chainId === config.preferredChainId,
  );
  const inventory = balances.find((c) => c.chainId === config.preferredChainId);
  if (
    preferred?.readiness !== 'READY' ||
    inventory?.maker.kind !== 'known' ||
    inventory.maker.value - inventory.makerReserved < config.gross - SPREAD
  )
    return null;
  const candidates = config.chains.flatMap((c) => {
    const b = balances.find((b) => b.chainId === c.chainId);
    if (
      c.chainId === config.preferredChainId ||
      !c.enabledForSweep ||
      c.readiness !== 'READY' ||
      suppressed.has(c.chainId) ||
      b?.merchant.kind !== 'known'
    )
      return [];
    const free = b.merchant.value - b.merchantReserved;
    return free >= config.threshold ? [{ chainId: c.chainId, free }] : [];
  });
  candidates.sort((a, b) =>
    a.free === b.free ? a.chainId - b.chainId : a.free > b.free ? -1 : 1,
  );
  return candidates[0]?.chainId ?? null;
}
export function hashMatch(terms: MatchTerms): Hex {
  const item = abis.ProtocolCodec.find(
    (x) => x.type === 'function' && x.name === 'hashMatch',
  );
  if (!item) throw new Error('Missing compiled protocol ABI');
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, ...item.inputs],
      [keccak256(stringToHex('Reactive402.Match.v1')), terms],
    ),
  );
}
export function paymentOptions(config: TreasuryConfig, now: number) {
  validateConfig(config);
  if (
    !Number.isFinite(now) ||
    now < config.fetchedAt ||
    now - config.fetchedAt > CONFIG_MAX_AGE_MS
  )
    throw new Error('Configuration unavailable or stale');
  return config.chains
    .filter((c) => c.acceptedForPayments && c.readiness === 'READY')
    .map((c) => ({
      scheme: 'exact' as const,
      network: c.network,
      asset: c.token,
      amount: PURCHASE_AMOUNT.toString(),
      payTo: c.merchantVault,
      maxTimeoutSeconds: 300,
      extra: {
        name: c.tokenName,
        version: c.tokenVersion,
        revision: config.revision.toString(),
      },
    }));
}
