import type { Address, Hex } from 'viem';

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
