import type { Address, Hex } from 'viem';
import type { PooledMatchTerms, TreasuryIntentLimits } from './index.js';

/** Financial amounts, timestamps and block numbers travel as decimal strings in JSON. */
export type PooledWireValue<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? PooledWireValue<U>[]
    : T extends object
      ? { [K in keyof T]: PooledWireValue<T[K]> }
      : T;

export interface PooledObservation {
  chainId: number;
  blockNumber: string;
  blockHash: Hex;
  txHash: Hex | null;
  logIndex: number | null;
  timestamp: string;
}

type Freshness = 'ready' | 'stale' | 'unknown';
type Direction = 'scarce' | 'neutral' | 'excess';
interface InventoryBand {
  entryLow: string;
  exitLow: string;
  target: string;
  exitHigh: string;
  entryHigh: string;
}

export interface PooledInventoryView {
  chainId: number;
  token: Address;
  vault: Address;
  cash: string;
  free: string;
  observedCash: string | null;
  reportedFree: string | null;
  payoutReserved: string;
  exitClaims: string;
  operatorFeesPayable: string;
  pendingDeposits: string;
  provisionalSource: string;
  unsolicitedCash: string;
  deficit: string;
  state: Freshness;
  observation: PooledObservation | null;
  inventoryRead: PooledObservation;
}
export interface PooledSignalView extends InventoryBand {
  chainId: number;
  revision: string;
  state: Freshness;
  direction: Direction | null;
  observation: PooledObservation | null;
}

export interface PooledSourceRuleView {
  poolId: Hex;
  sourceChainId: string;
  sourceVault: Address;
  destinationChainId: string;
  destinationRecipient: Address;
  operatorRecipient: Address;
  accumulationThreshold: string;
  operatingFloor: string;
  grossLot: string;
  minimumNet: string;
  maximumFee: string;
  expiresAt: string;
}
export interface PooledQuoteView {
  terms: PooledWireValue<PooledMatchTerms>;
  limits: PooledWireValue<TreasuryIntentLimits>;
  digest: Hex;
  totalBps: string;
}
export type PooledEvaluationView = {
  sourceChainId: number;
  observation: PooledObservation | null;
} & (
  | { quote: PooledQuoteView }
  | { reason: string; destinationChainId?: number; netCredit?: string }
);

export interface PooledPolicyView {
  merchantId: Hex;
  revision: string;
  mode: 'paused' | 'strict' | 'flexible';
  destinationsInPreferenceOrder: number[];
  allowRetainLocally: boolean;
  sources: PooledSourceRuleView[];
  evaluations: PooledEvaluationView[];
  observation: PooledObservation | null;
}

export interface PooledIntentView {
  matchId: Hex;
  terms: PooledWireValue<PooledMatchTerms>;
  decision: string;
  status: string;
  source: string;
  destination: string;
  allocated: boolean;
  observation: PooledObservation;
  recovery: string | null;
}
export interface PooledFeeView {
  kind: 'allocated' | 'collected';
  chainId: number;
  matchId: Hex;
  recipient: Address;
  gross: string | null;
  operatorFee: string;
  poolFee: string | null;
  observation: PooledObservation;
}

export interface PooledPositionView {
  owner: Address;
  shares: string;
  lockedShares: string;
  unit: 'sharesAtomic';
  observation: PooledObservation;
}
export interface PooledFundingView {
  chainId: number;
  provider: Address;
  target: Address;
  nativeBalance: string;
  reserve: string;
  debt: string;
  unit: 'wei';
  observation: PooledObservation;
}
export interface PooledPricingView {
  revision: string;
  band: InventoryBand;
  minimumTotalBps: string;
  maximumTotalBps: string;
  automationBps: string;
  basePoolBps: string;
  scarcityBps: string;
  freshnessSeconds: string;
  quoteSeconds: string;
  prepareSeconds: string;
  minimumNativeReserve: string;
}

export interface PooledMerchantBalanceView extends Pick<
  PooledInventoryView,
  | 'chainId'
  | 'token'
  | 'vault'
  | 'cash'
  | 'free'
  | 'observedCash'
  | 'reportedFree'
  | 'state'
  | 'observation'
  | 'inventoryRead'
> {
  merchantId: Hex;
  reserved: string;
}

export type PooledNativeCost = {
  action: string;
  chainId: number;
  unit: 'wei';
  category:
    | 'ordinary_reaction'
    | 'incremental_callback'
    | 'failure'
    | 'manual_recovery'
    | 'overhead';
} & (
  | {
      nativeFee: string;
      transactionHash: Hex;
      status: 'success' | 'reverted';
      observation: PooledObservation;
    }
  | {
      nativeFee: null;
      status: 'blocked';
      origin: PooledObservation;
      reason: string | null;
    }
);

export interface PooledSponsorshipCost {
  merchantId: Hex;
  chainId: number;
  transactionHash: Hex;
  blockNumber: string;
  blockHash: Hex;
  nativeFee: string;
  status: string;
  category: 'facilitator_sponsorship';
  unit: 'wei';
}

export interface PooledTreasuryView {
  deploymentId: Hex;
  poolId: Hex;
  unit: 'usdcAtomic';
  timestamp: string;
  inventory: PooledInventoryView[];
  merchantBalances: PooledMerchantBalanceView[];
  costs: PooledNativeCost[];
  sponsorship: PooledSponsorshipCost[];
  sponsorFunding: {
    chainId: number;
    address: Address | null;
    nativeBalance: string | null;
    unit: 'wei';
    state: 'known' | 'unknown' | 'ready';
    observation: PooledObservation | null;
  }[];
  signals: PooledSignalView[];
  policies: PooledPolicyView[];
  intents: PooledIntentView[];
  positions: PooledPositionView[];
  feeReserves: PooledFundingView[];
  fees: PooledFeeView[];
  quoteInputs: PooledPricingView;
  availability: string | null;
}
