import { expect, it, vi } from 'vitest';
import { attributePoolFees } from './pool-data.js';

const closes = [
  { blockNumber: 10n, args: { epoch: 1n, supply: 0n, gains: [0n, 0n] } },
  { blockNumber: 20n, args: { epoch: 2n, supply: 40n, gains: [60n, 0n] } },
  { blockNumber: 30n, args: { epoch: 3n, supply: 80n, gains: [100n, 20n] } },
] as const;
const counters = [
  { appliedEpoch: 3n, fees: 180n },
  { appliedEpoch: 3n, fees: 30n },
];

it('attributes gross pool fees only between share admission and exit', async () => {
  const balances = new Map([
    [19n, { owned: 0n, supply: 40n }],
    [29n, { owned: 40n, supply: 80n }],
  ]);
  const history = vi.fn(async (height: bigint) => balances.get(height)!);
  // The maker joined at the second price and withdrew at the third. Of
  // the 60 fee units accrued between them, the maker owned half.
  await expect(
    attributePoolFees(
      closes,
      3n,
      { owned: 0n, supply: 40n },
      counters,
      history,
    ),
  ).resolves.toBe(30n);
  expect(history.mock.calls).toEqual([[19n], [29n]]);
  // A different maker stayed in the pool and owns the entire current
  // supply. Their fees include 60 before the join, 30 alongside the
  // other maker, and all 90 fee units since the other maker withdrew.
  await expect(
    attributePoolFees(
      closes,
      3n,
      { owned: 40n, supply: 40n },
      counters,
      async (height) => ({ owned: 40n, supply: balances.get(height)!.supply }),
    ),
  ).resolves.toBe(180n);
});

it('rejects missing epochs or origin counters ahead of the ownership history', async () => {
  const noHistory = async () => {
    throw new Error('Unexpected archive read');
  };
  await expect(
    attributePoolFees(
      [closes[0]],
      2n,
      { owned: 0n, supply: 40n },
      counters,
      noHistory,
    ),
  ).rejects.toThrow('incomplete');
  await expect(
    attributePoolFees(
      [closes[0]],
      1n,
      { owned: 0n, supply: 40n },
      counters,
      noHistory,
    ),
  ).rejects.toThrow('different epochs');
});
