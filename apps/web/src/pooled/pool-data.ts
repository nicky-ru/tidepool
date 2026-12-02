import { erc20Abi, getAbiItem, isAddressEqual } from 'viem';
import type { Address, Hash } from 'viem';
import type { PooledDeployment } from '@reactive402/shared/pooled';
import {
  client,
  pooledLogs,
  requireRegistry,
  requireRoute,
  S,
  V,
} from './local.js';

export const shareRegister = (d: PooledDeployment) =>
  ({ abi: S, address: d.pool.shareRegister }) as const;

// The v0.2 Treasury freshness window. Local Hardhat chains mine on demand.
const testnetHeadWindow = 120n;
const observedHeights = new Map<string, bigint>();

async function readPoolBlock<T>(
  d: PooledDeployment,
  chainId: number,
  read: (blockNumber: bigint, blockHash: Hash) => Promise<T>,
) {
  const key = `${d.deploymentId}:${chainId}`;
  const previous = observedHeights.get(key);
  const rpc = client(chainId);
  const block = await rpc.getBlock();
  if (previous !== undefined && block.number < previous)
    throw new Error('RPC head moved backwards. Refresh the chain read.');
  const result = await read(block.number, block.hash);
  const canonical = await rpc.getBlock({ blockNumber: block.number });
  if (canonical.hash !== block.hash)
    throw new Error('Chain history changed during the read. Refresh the pool.');
  if (d.release === 'pooled-testnet-002') {
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (
      block.timestamp + testnetHeadWindow < now ||
      block.timestamp > now + testnetHeadWindow
    )
      throw new Error(
        'RPC head timestamp is out of date. Refresh the chain read.',
      );
  }
  if (block.number > (observedHeights.get(key) ?? -1n))
    observedHeights.set(key, block.number);
  return {
    ...result,
    blockNumber: block.number,
    timestamp: block.timestamp,
    blockHash: block.hash,
  };
}

export async function readPoolInventory(d: PooledDeployment, chainId: number) {
  const { rpc, route } = await requireRoute(d, chainId);
  return readPoolBlock(d, chainId, async (blockNumber) => {
    const vault = { abi: V, address: route.poolVault, blockNumber } as const;
    const [free, reserved, priorClaims, cash, accountedCash] =
      await Promise.all([
        rpc.readContract({ ...vault, functionName: 'freeBalance' }),
        rpc.readContract({ ...vault, functionName: 'payoutReserved' }),
        rpc.readContract({ ...vault, functionName: 'exitClaims' }),
        rpc.readContract({ ...vault, functionName: 'cash' }),
        rpc.readContract({ ...vault, functionName: 'accountedCash' }),
      ]);
    const deficit = accountedCash > cash ? accountedCash - cash : 0n;
    return {
      chainId,
      free,
      reserved,
      priorClaims,
      cash,
      accountedCash,
      deficit,
    };
  });
}

export async function poolTerms(d: PooledDeployment) {
  const { coord } = await requireRegistry(d);
  return readPoolBlock(d, d.coordinator.chainId, async (blockNumber) => {
    const contract = { ...shareRegister(d), blockNumber };
    const [supply, phase, impaired, cap, first, second, sides] =
      await Promise.all([
        coord.readContract({ ...contract, functionName: 'supply' }),
        coord.readContract({ ...contract, functionName: 'phase' }),
        coord.readContract({ ...contract, functionName: 'impaired' }),
        coord.readContract({ ...contract, functionName: 'maxMakerShares' }),
        coord.readContract({
          ...contract,
          functionName: 'chainIds',
          args: [0n],
        }),
        coord.readContract({
          ...contract,
          functionName: 'chainIds',
          args: [1n],
        }),
        Promise.all(
          d.routes.map(async (route, index) => {
            const args = [BigInt(index)] as const;
            const [inventory, chainCap, target] = await Promise.all([
              readPoolInventory(d, route.chainId),
              coord.readContract({ ...contract, functionName: 'caps', args }),
              coord.readContract({
                ...contract,
                functionName: 'targets',
                args,
              }),
            ]);
            return { ...inventory, cap: chainCap, target };
          }),
        ),
      ]);
    if (
      first !== BigInt(d.routes[0]!.chainId) ||
      second !== BigInt(d.routes[1]!.chainId)
    )
      throw new Error('Pool basket chain order changed.');
    return {
      supply,
      phase,
      impaired,
      cap,
      sides,
      nav: sides.reduce((total, side) => total + side.free, 0n),
    };
  });
}

export async function funding(
  d: PooledDeployment,
  id: number,
  account: Address,
) {
  const { rpc, route } = await requireRoute(d, id);
  return readPoolBlock(d, id, async (blockNumber) => {
    const token = { abi: erc20Abi, address: route.token, blockNumber } as const;
    const [balance, allowance] = await Promise.all([
      rpc.readContract({
        ...token,
        functionName: 'balanceOf',
        args: [account],
      }),
      rpc.readContract({
        ...token,
        functionName: 'allowance',
        args: [account, route.poolVault],
      }),
    ]);
    return { balance, allowance };
  });
}

export async function ownedShares(d: PooledDeployment, account: Address) {
  const { coord } = await requireRegistry(d);
  return readPoolBlock(d, d.coordinator.chainId, async (blockNumber) => {
    const share = { ...shareRegister(d), blockNumber };
    const [owned, locked, supply] = await Promise.all([
      coord.readContract({ ...share, functionName: 'shares', args: [account] }),
      coord.readContract({ ...share, functionName: 'locked', args: [account] }),
      coord.readContract({ ...share, functionName: 'supply' }),
    ]);
    return { owned, locked, supply };
  });
}

type FeeClose = {
  blockNumber: bigint;
  args: { epoch: bigint; supply: bigint; gains: readonly [bigint, bigint] };
};

export async function attributePoolFees(
  closes: readonly FeeClose[],
  pricedEpoch: bigint,
  current: { supply: bigint; owned: bigint },
  counters: readonly { fees: bigint; appliedEpoch: bigint }[],
  historicalShares: (
    blockNumber: bigint,
  ) => Promise<{ supply: bigint; owned: bigint }>,
) {
  const { owned, supply } = current;
  if (BigInt(closes.length) !== pricedEpoch)
    throw new Error('Pool fee history is incomplete.');
  let lastGains: readonly [bigint, bigint] = [0n, 0n];
  let earned = 0n;
  for (const [index, close] of closes.entries()) {
    const { gains, supply: preFlowSupply } = close.args;
    if (
      close.args.epoch !== BigInt(index + 1) ||
      gains[0] < lastGains[0] ||
      gains[1] < lastGains[1]
    )
      throw new Error('Pool fee history is inconsistent.');
    const fees = gains[0] - lastGains[0] + gains[1] - lastGains[1];
    lastGains = gains;
    if (fees === 0n) continue;
    // Shares only change during pricing. When two epochs price in a
    // block, a block-level archive read cannot isolate the second flow.
    if (closes[index - 1]?.blockNumber === close.blockNumber)
      throw new Error(
        'Historical ownership is unavailable for this pricing block.',
      );
    const { owned: walletShares, supply: totalShares } = await historicalShares(
      close.blockNumber - 1n,
    );
    if (
      totalShares !== preFlowSupply ||
      walletShares > totalShares ||
      totalShares === 0n
    )
      throw new Error('Historical share ownership could not be verified.');
    earned += (fees * walletShares) / totalShares;
  }
  let unpriced = 0n;
  for (const [index, counter] of counters.entries()) {
    const baseline = lastGains[index]!;
    if (
      counter.fees < baseline ||
      counter.appliedEpoch > pricedEpoch ||
      (counter.fees > baseline && counter.appliedEpoch !== pricedEpoch)
    )
      throw new Error('Pool fee observations are from different epochs.');
    unpriced += counter.fees - baseline;
  }
  if (owned > supply || (unpriced > 0n && supply === 0n))
    throw new Error('Current share ownership could not be verified.');
  if (unpriced > 0n) earned += (unpriced * owned) / supply;
  return earned;
}

type MinedFeeClose = FeeClose & { blockHash: Hash };
const publicFeeHistory = new Map<string, MinedFeeClose[]>();

async function feeHistory(
  d: PooledDeployment,
  tip: bigint,
  pricedEpoch: bigint,
) {
  const coord = client(d.coordinator.chainId);
  const share = shareRegister(d);
  const event = getAbiItem({ abi: S, name: 'EpochClosed' });
  const start = BigInt(d.coordinator.startBlock);
  if (pricedEpoch === 0n) return [];
  if (d.release === 'local-v02-001')
    return coord.getLogs({
      address: share.address,
      event,
      fromBlock: start,
      toBlock: tip,
      strict: true,
    });

  const key = `${d.deploymentId}:${share.address}`;
  const previous = publicFeeHistory.get(key);
  const last = previous?.at(-1);
  const history: MinedFeeClose[] = [];
  if (
    previous &&
    last &&
    last.blockNumber <= tip &&
    last.args.epoch <= pricedEpoch &&
    (await coord.getBlock({ blockNumber: last.blockNumber })).hash ===
      last.blockHash
  )
    history.push(...previous);

  for (
    let target = BigInt(history.length) + 1n;
    target <= pricedEpoch;
    ++target
  ) {
    let low = history.at(-1)?.blockNumber ?? start;
    let high = tip;
    // The priced epoch is monotonic. An epoch in CLOSING still belongs
    // to the preceding share distribution until priceEpoch executes.
    while (low < high) {
      const mid = (low + high) / 2n;
      const at = { ...share, blockNumber: mid };
      const [epoch, phase] = await Promise.all([
        coord.readContract({ ...at, functionName: 'epoch' }),
        coord.readContract({ ...at, functionName: 'phase' }),
      ]);
      if ((phase === 1 ? epoch - 1n : epoch) < target) low = mid + 1n;
      else high = mid;
    }
    const matches = await coord.getLogs({
      address: share.address,
      event,
      args: { epoch: target },
      fromBlock: low,
      toBlock: low,
      strict: true,
    });
    if (
      matches.length !== 1 ||
      matches[0]!.args.epoch !== target ||
      matches[0]!.blockNumber !== low
    )
      throw new Error('Pool fee history is incomplete.');
    history.push(matches[0]!);
  }
  publicFeeHistory.set(key, history);
  return history;
}

// Fees increase the pool's equity. There is no separate per-maker fee token
// or claim. Estimate the wallet's gross share, rounding down per interval.
export async function lpFeesEarned(d: PooledDeployment, account: Address) {
  const { coord } = await requireRegistry(d);
  const chain = d.coordinator.chainId;
  const share = shareRegister(d);
  const { earned } = await readPoolBlock(d, chain, async (blockNumber) => {
    const at = { ...share, blockNumber };
    const [epoch, phase, supply, owned, counters] = await Promise.all([
      coord.readContract({ ...at, functionName: 'epoch' }),
      coord.readContract({ ...at, functionName: 'phase' }),
      coord.readContract({ ...at, functionName: 'supply' }),
      coord.readContract({
        ...at,
        functionName: 'shares',
        args: [account],
      }),
      Promise.all(
        d.routes.map(async ({ chainId }, index) => {
          const [{ rpc, route }, registeredChain] = await Promise.all([
            requireRoute(d, chainId),
            coord.readContract({
              ...at,
              functionName: 'chainIds',
              args: [BigInt(index)],
            }),
          ]);
          if (registeredChain !== BigInt(chainId))
            throw new Error('Pool basket chain order changed.');
          return readPoolBlock(d, chainId, async (originBlock) => {
            const vault = {
              abi: V,
              address: route.poolVault,
              blockNumber: originBlock,
            } as const;
            const [fees, appliedEpoch] = await Promise.all([
              rpc.readContract({
                ...vault,
                functionName: 'poolFeesEarned',
              }),
              rpc.readContract({ ...vault, functionName: 'appliedEpoch' }),
            ]);
            return { fees, appliedEpoch };
          });
        }),
      ),
    ]);
    const pricedEpoch = phase === 1 ? epoch - 1n : epoch;
    const closes = await feeHistory(d, blockNumber, pricedEpoch);
    const earned = await attributePoolFees(
      closes,
      pricedEpoch,
      { supply, owned },
      counters,
      async (height) => {
        const before = { ...share, blockNumber: height };
        const [owned, supply] = await Promise.all([
          coord.readContract({
            ...before,
            functionName: 'shares',
            args: [account],
          }),
          coord.readContract({ ...before, functionName: 'supply' }),
        ]);
        return { owned, supply };
      },
    );
    return { earned };
  });
  return earned;
}

export async function lpRequests(d: PooledDeployment, account: Address) {
  const { coord } = await requireRegistry(d);
  const share = shareRegister(d);
  const [queued, price] = await Promise.all([
    pooledLogs(
      d,
      d.coordinator.chainId,
      `exits:${account}`,
      BigInt(d.coordinator.startBlock),
      (fromBlock, toBlock) =>
        coord.getLogs({
          address: share.address,
          event: getAbiItem({ abi: S, name: 'ExitQueued' }),
          args: { maker: account },
          fromBlock,
          toBlock,
          strict: true,
        }),
    ),
    coord.readContract({ ...share, functionName: 'phase' }),
  ]);
  const exits = await Promise.all(
    queued.map(async ({ args, transactionHash }) => {
      const record = await coord.readContract({
        ...share,
        functionName: 'exitRecord',
        args: [args.id],
      });
      if (!isAddressEqual(record.maker, account))
        throw new Error('Exit belongs to another wallet.');
      const claims =
        record.pricedEpoch === 0n
          ? []
          : await Promise.all(
              d.routes.map(async (route, index) => {
                const rpc = client(route.chainId);
                const vault = { abi: V, address: route.poolVault } as const;
                const [claim, applied] = await Promise.all([
                  rpc.readContract({
                    ...vault,
                    functionName: 'claims',
                    args: [args.id],
                  }),
                  rpc.readContract({ ...vault, functionName: 'appliedEpoch' }),
                ]);
                return {
                  chainId: route.chainId,
                  amount: record.claims[index]!,
                  state:
                    claim[2] > 0n
                      ? 'claimable'
                      : applied >= record.pricedEpoch
                        ? 'paid'
                        : 'awaiting delivery',
                };
              }),
            );
      return { id: args.id, transactionHash, ...record, claims };
    }),
  );
  const depositAdmission = await pooledLogs(
    d,
    d.coordinator.chainId,
    `deposit-credits:${account}`,
    BigInt(d.coordinator.startBlock),
    (fromBlock, toBlock) =>
      coord.getLogs({
        address: share.address,
        event: getAbiItem({ abi: S, name: 'DepositAdmitted' }),
        args: { maker: account },
        fromBlock,
        toBlock,
        strict: true,
      }),
  );
  const deposits = (
    await Promise.all(
      d.routes.map(async (route) => {
        const { rpc } = await requireRoute(d, route.chainId);
        const logs = await pooledLogs(
          d,
          route.chainId,
          `deposits:${account}`,
          BigInt(route.startBlock),
          (fromBlock, toBlock) =>
            rpc.getLogs({
              address: route.poolVault,
              event: getAbiItem({ abi: V, name: 'DepositQueued' }),
              args: { maker: account },
              fromBlock,
              toBlock,
              strict: true,
            }),
        );
        return Promise.all(
          logs.map(async ({ args, transactionHash }) => {
            const state = await rpc.readContract({
              abi: V,
              address: route.poolVault,
              functionName: 'depositState',
              args: [args.id],
            });
            const issued = depositAdmission.find(
              ({ args: a }) => a.id === args.id,
            );
            return {
              id: args.id,
              chainId: route.chainId,
              amount: args.amount,
              minimum: args.minimum,
              transactionHash,
              state,
              credited: issued?.args.units,
              creditHash: issued?.transactionHash,
            };
          }),
        );
      }),
    )
  ).flat();
  return { exits: exits.reverse(), deposits: deposits.reverse(), phase: price };
}
