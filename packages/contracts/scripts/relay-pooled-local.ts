import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { network } from 'hardhat';
import type { NetworkConnection } from 'hardhat/types/network';
import { MultiProcessMutex } from '@nomicfoundation/hardhat-utils/synchronization';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };
import { createLocalRelay } from './pooled-relay.js';
import { parsePooledDeployment } from '@reactive402/shared/pooled';

const path = process.env.POOLED_DEPLOYMENT;
if (!path)
  throw new Error(
    'Set POOLED_DEPLOYMENT to the absolute path of the local deployment manifest',
  );
const manifestPath = await realpath(path);
const manifest = parsePooledDeployment(await readFile(manifestPath, 'utf8'));
const directory = dirname(manifestPath);
const lock = new MultiProcessMutex(join(directory, 'relay.lock'), 1000);
await lock.use(async () => {
  const connections = new Map<number, NetworkConnection>();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    for (const route of profile.networks)
      connections.set(route.chainId, await network.create(route.name + 'Rpc'));
    const relay = await createLocalRelay(
      manifest,
      connections,
      join(directory, 'relay.sqlite'),
    );
    try {
      console.log('Local Omni transport ready for', manifest.deploymentId);
      while (!shutdown.signal.aborted) {
        const { delivered } = await relay.tick();
        if (!delivered)
          await delay(500, undefined, { signal: shutdown.signal }).catch(
            (error) => {
              if (!shutdown.signal.aborted) throw error;
            },
          );
      }
    } finally {
      await relay.close();
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await Promise.all([...connections.values()].map((c) => c.close()));
  }
});
