import { pooledAbis } from '@reactive402/shared/pooled';
import type {
  Account,
  Address,
  Chain,
  Hex,
  PublicClient,
  Transport,
  WalletClient,
} from 'viem';
import { zeroHash } from 'viem';

type QueueContext = {
  client: PublicClient;
  automator: Address;
  coordinator: Address;
  poolId: Hex;
  shareRegister: Address;
};

export async function queuedSweepReady({
  client,
  automator,
  coordinator,
  poolId,
  shareRegister,
}: QueueContext): Promise<boolean> {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const [head, tail] = await Promise.all([
    client.readContract({
      address: automator,
      abi: pooledAbis.SweepAutomator,
      functionName: 'queueHead',
      blockNumber,
    }),
    client.readContract({
      address: automator,
      abi: pooledAbis.SweepAutomator,
      functionName: 'queueTail',
      blockNumber,
    }),
  ]);
  if (head >= tail) return false;

  const [active, paused, gated] = await Promise.all([
    client.readContract({
      address: coordinator,
      abi: pooledAbis.PooledCoordinator,
      functionName: 'activeMatch',
      args: [poolId],
      blockNumber,
    }),
    client.readContract({
      address: coordinator,
      abi: pooledAbis.PooledCoordinator,
      functionName: 'paused',
      args: [poolId],
      blockNumber,
    }),
    client.readContract({
      address: shareRegister,
      abi: pooledAbis.PoolShareRegister,
      functionName: 'gated',
      blockNumber,
    }),
  ]);
  return active === zeroHash && !paused && !gated;
}

export async function drainQueuedSweep(
  context: QueueContext & {
    wallet: WalletClient<Transport, Chain | undefined, Account>;
  },
) {
  const { client, wallet, automator } = context;
  if (!(await queuedSweepReady(context))) return;

  // If a previous submission is still pending, wait for it even after a restart.
  const address = wallet.account.address;
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address, blockTag: 'latest' }),
    client.getTransactionCount({ address, blockTag: 'pending' }),
  ]);
  if (pending > latest) return;

  const call = {
    address: automator,
    abi: pooledAbis.SweepAutomator,
    functionName: 'drainQueue',
    gas: 2_000_000n,
  } as const;
  await client.simulateContract({ ...call, account: wallet.account });
  const hash = await wallet.writeContract({
    ...call,
    chain: wallet.chain,
    maxPriorityFeePerGas: 1n,
  });
  return client.waitForTransactionReceipt({ hash, timeout: 30_000 });
}
