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

export async function poolTerms(d: PooledDeployment) {
  const { coord } = await requireRegistry(d);
  const share = shareRegister(d);
  const block = await coord.getBlock();
  const contract = { ...share, blockNumber: block.number };
  const [supply, phase, impaired, cap, first, second] = await Promise.all([
    coord.readContract({ ...contract, functionName: 'supply' }),
    coord.readContract({ ...contract, functionName: 'phase' }),
    coord.readContract({ ...contract, functionName: 'impaired' }),
    coord.readContract({ ...contract, functionName: 'maxMakerShares' }),
    coord.readContract({ ...contract, functionName: 'chainIds', args: [0n] }),
    coord.readContract({ ...contract, functionName: 'chainIds', args: [1n] }),
  ]);
  if (
    first !== BigInt(d.routes[0]!.chainId) ||
    second !== BigInt(d.routes[1]!.chainId)
  )
    throw new Error('Pool basket chain order changed.');
  const sides = await Promise.all(
    d.routes.map(async (route, index) => {
      const { rpc } = await requireRoute(d, route.chainId);
      const block = await rpc.getBlock();
      const vault = {
        abi: V,
        address: route.poolVault,
        blockNumber: block.number,
      } as const;
      const [free, chainCap, target, priorClaims] = await Promise.all([
        rpc.readContract({ ...vault, functionName: 'freeBalance' }),
        coord.readContract({
          ...contract,
          functionName: 'caps',
          args: [BigInt(index)],
        }),
        coord.readContract({
          ...contract,
          functionName: 'targets',
          args: [BigInt(index)],
        }),
        rpc.readContract({ ...vault, functionName: 'exitClaims' }),
      ]);
      return {
        chainId: route.chainId,
        free,
        cap: chainCap,
        target,
        priorClaims,
        blockNumber: block.number,
        timestamp: block.timestamp,
      };
    }),
  );
  return {
    supply,
    phase,
    impaired,
    cap,
    sides,
    nav: sides.reduce((total, side) => total + side.free, 0n),
    blockNumber: block.number,
    timestamp: block.timestamp,
  };
}

export async function funding(
  d: PooledDeployment,
  id: number,
  account: Address,
) {
  const { rpc, route } = await requireRoute(d, id);
  const token = { abi: erc20Abi, address: route.token } as const;
  const [balance, allowance] = await Promise.all([
    rpc.readContract({ ...token, functionName: 'balanceOf', args: [account] }),
    rpc.readContract({
      ...token,
      functionName: 'allowance',
      args: [account, route.poolVault],
    }),
  ]);
  return { balance, allowance };
}

export async function ownedShares(d: PooledDeployment, account: Address) {
  const { coord } = await requireRegistry(d);
  const block = await coord.getBlock();
  const share = { ...shareRegister(d), blockNumber: block.number };
  const [owned, locked] = await Promise.all([
    coord.readContract({ ...share, functionName: 'shares', args: [account] }),
    coord.readContract({ ...share, functionName: 'locked', args: [account] }),
  ]);
  return {
    owned,
    locked,
    blockNumber: block.number,
    timestamp: block.timestamp,
  };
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
