import { setTimeout as delay } from 'node:timers/promises';
import { pooledAbis } from '@reactive402/shared/pooled';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { drainQueuedSweep, queuedSweepReady } from './pooled-sweep-keeper.js';
import deployment from '../../shared/src/v02/pooled-testnet-004.json' with { type: 'json' };

const rpc = process.env.REACTIVE_RPC ?? 'https://lasna-rpc.rnk.dev/';
const chain = defineChain({
  id: deployment.coordinator.chainId,
  name: 'Reactive Lasna',
  nativeCurrency: { name: 'Lasna REACT', symbol: 'lREACT', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
const client = createPublicClient({ chain, transport: http(rpc) });
if ((await client.getChainId()) !== chain.id) {
  throw new Error('REACTIVE_RPC must point to Reactive Lasna (5318007)');
}

const coordinator = deployment.coordinator.address as Hex;
const poolId = deployment.pool.poolId as Hex;
const shareRegister = deployment.pool.shareRegister as Hex;
async function currentAutomator() {
  return client.readContract({
    address: coordinator,
    abi: pooledAbis.PooledCoordinator,
    functionName: 'automator',
  });
}

const automator = await currentAutomator();
if (
  isAddressEqual(automator, zeroAddress) ||
  !isAddressEqual(
    await client.readContract({
      address: automator,
      abi: pooledAbis.SweepAutomator,
      functionName: 'coordinator',
    }),
    coordinator,
  ) ||
  (await client.readContract({
    address: automator,
    abi: pooledAbis.SweepAutomator,
    functionName: 'poolId',
  })) !== poolId
) {
  throw new Error(
    'The live automator does not match the 004 coordinator and pool',
  );
}

const context = { client, automator, coordinator, poolId, shareRegister };
if (!process.argv.includes('--broadcast')) {
  console.log(
    JSON.stringify({
      network: chain.name,
      automator,
      queueCanDrain: await queuedSweepReady(context),
    }),
  );
} else {
  const key = process.env.SWEEP_KEEPER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('Set SWEEP_KEEPER_PRIVATE_KEY to a dedicated Lasna signer');
  }
  const account = privateKeyToAccount(key as Hex);
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });
  if ((await client.getBalance({ address: account.address })) === 0n) {
    throw new Error('The sweep keeper wallet needs Lasna lREACT');
  }

  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    console.log('Sweep keeper ready', account.address, automator);
    while (!shutdown.signal.aborted) {
      let interval = 4_000;
      try {
        if (!isAddressEqual(await currentAutomator(), automator)) {
          console.error('The 004 automator changed. Restart the sweep keeper.');
          process.exitCode = 1;
          break;
        }
        const receipt = await drainQueuedSweep({ ...context, wallet });
        if (receipt) {
          const opened = parseEventLogs({
            abi: pooledAbis.SweepAutomator,
            eventName: 'AutoSweepOpened',
            logs: receipt.logs,
          });
          console.log(
            'Queue transaction',
            receipt.transactionHash,
            receipt.status,
            ...opened.map((event) => event.args.matchId),
          );
          if (opened.length === 0) interval = 10_000;
        }
      } catch (error) {
        // Print only the error class. Provider errors can include authenticated RPC URLs.
        console.error(
          'Sweep keeper tick failed',
          error instanceof Error ? error.name : 'unknown',
        );
        interval = 15_000;
      }
      try {
        await delay(interval, undefined, { signal: shutdown.signal });
      } catch (error) {
        if (!shutdown.signal.aborted) throw error;
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
