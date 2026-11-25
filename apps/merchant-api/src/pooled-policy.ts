import {
  pooledQuoteDigest,
  standingAuthorizationDigest,
  treasuryIntentTypedData,
  type PooledMatchTerms,
  type TreasuryIntentLimits,
} from '@reactive402/shared/pooled';
import { hashTypedData, zeroHash, type Address, type Hex } from 'viem';

export interface InventoryBand {
  entryLow: bigint;
  exitLow: bigint;
  target: bigint;
  exitHigh: bigint;
  entryHigh: bigint;
}

export type Direction = 'scarce' | 'neutral' | 'excess';

export function directionFor(
  free: bigint,
  band: InventoryBand,
  previous: Direction,
): Direction {
  if (free <= band.entryLow || (previous === 'scarce' && free < band.exitLow))
    return 'scarce';
  if (free >= band.entryHigh || (previous === 'excess' && free > band.exitHigh))
    return 'excess';
  return 'neutral';
}

export const localPricing = {
  revision: '1',
  band: {
    entryLow: 75_000_000n,
    exitLow: 90_000_000n,
    target: 100_000_000n,
    exitHigh: 110_000_000n,
    entryHigh: 125_000_000n,
  },
  minimumTotalBps: 12n,
  maximumTotalBps: 65n,
  automationBps: 10n,
  basePoolBps: 20n,
  scarcityBps: 15n,
  freshnessSeconds: 120n,
  quoteSeconds: 45n,
  prepareSeconds: 60n,
  minimumNativeReserve: 1_000_000_000_000_000n,
} as const;

export function feeAmounts(
  gross: bigint,
  source: Direction,
  destination: Direction,
) {
  const p = localPricing;
  const pressure = (state: Direction) =>
    state === 'scarce' ? 1n : state === 'excess' ? -1n : 0n;
  const raw =
    p.automationBps +
    p.basePoolBps +
    (pressure(destination) - pressure(source)) * p.scarcityBps;
  const bps =
    raw < p.minimumTotalBps
      ? p.minimumTotalBps
      : raw > p.maximumTotalBps
        ? p.maximumTotalBps
        : raw;
  const total = (gross * bps + 9_999n) / 10_000n;
  const operatorFee = (gross * p.automationBps + 9_999n) / 10_000n;
  return {
    operatorFee,
    poolFee: total - operatorFee,
    netCredit: gross - total,
    totalFee: total,
    totalBps: bps,
  };
}

export interface SourceRule {
  poolId: Hex;
  sourceChainId: bigint;
  sourceVault: Address;
  destinationChainId: bigint;
  destinationRecipient: Address;
  operatorRecipient: Address;
  accumulationThreshold: bigint;
  operatingFloor: bigint;
  grossLot: bigint;
  minimumNet: bigint;
  maximumFee: bigint;
  expiresAt: bigint;
}

export function candidate(
  terms: PooledMatchTerms,
  limits: TreasuryIntentLimits,
  source: Direction,
  destination: Direction,
  availableDestination: bigint,
  destinationFloor: bigint,
) {
  const fee = feeAmounts(terms.grossDebit, source, destination);
  if (
    fee.netCredit <= 0n ||
    fee.netCredit < limits.minimumNetPayout ||
    fee.totalFee > limits.maximumTotalFee ||
    fee.totalFee * 10_000n > terms.grossDebit * localPricing.maximumTotalBps
  )
    return { reason: 'fee_limit_after_rounding' } as const;
  if (availableDestination < fee.netCredit + destinationFloor)
    return { reason: 'destination_inventory' } as const;
  const priced = {
    ...terms,
    operatorFee: fee.operatorFee,
    poolFee: fee.poolFee,
    netCredit: fee.netCredit,
  };
  const authorizationDigest =
    terms.authorizationKind === 1
      ? standingAuthorizationDigest(priced)
      : hashTypedData(treasuryIntentTypedData(priced, limits));
  return {
    quote: {
      terms: { ...priced, authorizationDigest },
      limits,
      digest: pooledQuoteDigest(priced),
      totalBps: fee.totalBps,
    },
  } as const;
}

export function emptyAmounts() {
  return {
    authorizationDigest: zeroHash,
    netCredit: 0n,
    operatorFee: 0n,
    poolFee: 0n,
  };
}
