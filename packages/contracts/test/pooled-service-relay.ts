import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { network } from 'hardhat';
import type { NetworkConnection } from 'hardhat/types/network';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };
import { parsePooledDeployment } from '@reactive402/shared/pooled';
import { deployPooledLocal } from '../scripts/pooled-local.js';
import { createLocalRelay } from '../scripts/pooled-relay.js';

void test('durable local transport restores origin cursors and recovers blocked snapshot delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'r402-local-relay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'relay.sqlite');
  const connections = new Map<number, NetworkConnection>();
  for (const { chainId, name } of profile.networks) {
    const c = await network.create(name);
    t.after(() => c.close());
    connections.set(chainId, c);
  }
  const cc = connections.get(31339)!,
    base = connections.get(31337)!;
  const manifest = parsePooledDeployment(
    JSON.stringify(
      await deployPooledLocal({
        coordinatorChain: cc,
        paymentChains: [base, connections.get(31338)!],
      }),
    ),
  );
  const route = manifest.routes[0]!;
  const coordinator = await cc.viem.getContractAt(
    'PooledCoordinator',
    manifest.coordinator.address,
  );
  const proxy = await base.viem.getContractAt(
    'RouterTestProxy',
    route.callbackProxy,
  );
  const vault = route.merchantVaults[0]!.vault;
  const token = await base.viem.getContractAt(
    'AuthorizationToken',
    route.token,
  );
  await token.write.mint([vault, 42_000_000n]);
  let relay = await createLocalRelay(manifest, connections, db);
  try {
    assert((await relay.tick()).delivered > 0);
    const observed = await coordinator.read.observation([31337n, vault]);
    assert.equal(observed[0], true);
    assert.equal(observed[1], 42_000_000n);
  } finally {
    await relay.close();
  }
  await proxy.write.setDebt([route.router, 1n]);
  await coordinator.write.reconcile([31337n, vault]);
  relay = await createLocalRelay(manifest, connections, db);
  try {
    assert.deepEqual(await relay.tick(), { delivered: 0, blocked: 1 });
    assert.deepEqual(await relay.tick(), { delivered: 0, blocked: 0 });
    assert.equal(
      (await coordinator.read.observation([31337n, vault]))[0],
      false,
    );
    await proxy.write.depositTo([route.router], { value: 1n });
    await coordinator.write.reconcile([31337n, vault]);
    assert((await relay.tick()).delivered >= 2);
    assert.equal(
      (await coordinator.read.observation([31337n, vault]))[0],
      true,
    );
  } finally {
    await relay.close();
  }
});
