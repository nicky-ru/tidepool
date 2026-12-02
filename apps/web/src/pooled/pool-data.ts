import { erc20Abi, getAbiItem, isAddressEqual } from 'viem';
import type { Address } from 'viem';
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
  read: (blockNumber: bigint) => Promise<T>,
) {
  const key = `${d.deploymentId}:${chainId}`;
  const previous = observedHeights.get(key);
  const rpc = client(chainId);
  const block = await rpc.getBlock();
  if (previous !== undefined && block.number < previous)
    throw new Error('RPC head moved backwards. Refresh the chain read.');
  const result = await read(block.number);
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
    const [owned, locked] = await Promise.all([
      coord.readContract({ ...share, functionName: 'shares', args: [account] }),
      coord.readContract({ ...share, functionName: 'locked', args: [account] }),
    ]);
    return { owned, locked };
  });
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
