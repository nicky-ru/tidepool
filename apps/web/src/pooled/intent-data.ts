import {
  decodeAbiParameters,
  getAbiItem,
  isAddressEqual,
  type Address,
} from 'viem';
import type {
  PooledDeployment,
  PooledIntentView,
} from '@reactive402/shared/pooled';
import { pooledLogs, requireRegistry, requireRoute } from './local.js';

export async function coordinatorOperator(
  d: PooledDeployment,
  expected: Address,
) {
  const binding = await requireRegistry(d);
  const operator = await binding.coord.readContract({
    ...binding.registry,
    functionName: 'operator',
  });
  if (
    !isAddressEqual(operator, expected) ||
    !isAddressEqual(d.operator, expected)
  )
    throw new Error('This wallet lacks the coordinator operator capability.');
  return binding;
}
export async function readPause(d: PooledDeployment) {
  const { coord, registry } = await requireRegistry(d);
  const operator = await coord.readContract({
    ...registry,
    functionName: 'operator',
  });
  if (!isAddressEqual(operator, d.operator))
    throw new Error('Operator binding changed.');
  const args = [d.pool.poolId] as const;
  const [pool, ...routes] = await Promise.all([
    coord.readContract({ ...registry, functionName: 'paused', args }),
    ...d.routes.map(async ({ chainId }) => {
      const { rpc, router } = await requireRoute(d, chainId);
      return {
        chainId,
        paused: await rpc.readContract({
          ...router,
          functionName: 'paused',
          args,
        }),
      };
    }),
  ]);
  return { pool, routes, operator };
}
export async function originLegs(
  d: PooledDeployment,
  intent: PooledIntentView,
) {
  const { terms, matchId } = intent;
  const sides = [
    {
      chainId: Number(terms.sourceChainId),
      boundRouter: terms.sourceRouter,
      vault: terms.sourceVault,
    },
    {
      chainId: Number(terms.destinationChainId),
      boundRouter: terms.destinationRouter,
      vault: terms.destinationPoolVault,
    },
  ];
  return Promise.all(
    sides.map(async ({ chainId, boundRouter, vault }) => {
      const { rpc, route, router } = await requireRoute(d, chainId);
      if (!isAddressEqual(router.address, boundRouter))
        throw new Error('The intent router binding changed.');
      const block = await rpc.getBlock();
      const leg = await rpc.readContract({
        ...router,
        functionName: 'legs',
        args: [matchId],
        blockNumber: block.number,
      });
      const event = getAbiItem({ abi: router.abi, name: 'Evidence' });
      const evidence = await pooledLogs(
        d,
        chainId,
        'router-evidence',
        BigInt(route.startBlock),
        (fromBlock, toBlock) =>
          rpc.getLogs({
            address: router.address,
            event,
            fromBlock,
            toBlock,
            strict: true,
          }),
        block,
      );
      const legFields = getAbiItem({ abi: router.abi, name: 'legs' }).outputs;
      const matching = evidence
        .filter(
          ({ args }) =>
            args.deploymentId === d.deploymentId &&
            args.subject === matchId &&
            args.kind === 1 &&
            isAddressEqual(args.vault, vault) &&
            isAddressEqual(args.token, route.token),
        )
        .map((item) => ({
          item,
          fields: decodeAbiParameters(legFields, item.args.data),
        }));
      const receipt = matching.find(({ fields }) => fields[3] === leg[3])?.item;
      const allocation = matching.find(({ fields }) => fields[4])?.item;
      return {
        chainId,
        router: router.address,
        recipient: leg[1],
        amount: leg[2],
        state: leg[3],
        allocated: leg[4],
        txHash: receipt?.transactionHash,
        blockNumber: receipt?.blockNumber,
        allocationHash: allocation?.transactionHash,
        checkedAt: block.number,
      };
    }),
  );
}
