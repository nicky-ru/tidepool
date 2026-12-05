import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { network } from 'hardhat';
import type { NetworkConnection } from 'hardhat/types/network';
import { parseEventLogs } from 'viem';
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

  const router = await base.viem.getContractAt('PooledRouter', route.router);
  const localOwner = (await base.viem.getWalletClients())[8]!.account;
  const client = await base.viem.getPublicClient();
  const created = await client.waitForTransactionReceipt({
    hash: await router.write.createMerchantVault({ account: localOwner }),
  });
  const [creation] = parseEventLogs({
    abi: router.abi,
    eventName: 'MerchantVaultCreated',
    logs: created.logs,
  });
  assert(creation);
  const { merchantId, vault: factoryVault } = creation.args;
  await token.write.mint([factoryVault, 4_000_000n]);
  relay = await createLocalRelay(manifest, connections, db);
  try {
    assert.deepEqual(await relay.tick(), { delivered: 1, blocked: 0 });
    assert.equal(
      (await coordinator.read.observation([31337n, factoryVault]))[0],
      false,
    );
  } finally {
    await relay.close();
  }

  const owner = (await cc.viem.getWalletClients())[8]!.account;
  const mandate = await cc.viem.getContractAt(
    'TreasuryMandates',
    manifest.coordinator.mandates,
  );
  const lasna = await cc.viem.getPublicClient();
  await mandate.write.setPolicy(
    [
      merchantId,
      0n,
      [
        {
          poolId: manifest.pool.poolId,
          sourceChainId: 31337n,
          sourceVault: factoryVault,
          destinationChainId: 31338n,
          destinationRecipient: owner.address,
          operatorRecipient: manifest.operator,
          accumulationThreshold: 1_000_000n,
          operatingFloor: 0n,
          grossLot: 1_000_000n,
          minimumNet: 990_000n,
          maximumFee: 10_000n,
          expiresAt: (await lasna.getBlock()).timestamp + 10_000n,
        },
      ],
    ],
    { account: owner },
  );
  await coordinator.write.fundReserve({ value: 10n ** 18n });
  await coordinator.write.enrollMerchant([owner.address, 31337n, factoryVault]);
  relay = await createLocalRelay(manifest, connections, db);
  try {
    assert.deepEqual(await relay.tick(), { delivered: 2, blocked: 0 });
    const observation = await coordinator.read.observation([
      31337n,
      factoryVault,
    ]);
    assert.deepEqual(observation.slice(0, 4), [
      true,
      4_000_000n,
      4_000_000n,
      1n,
    ]);
    await token.write.mint([factoryVault, 1_000_000n]);
    assert.deepEqual(await relay.tick(), { delivered: 0, blocked: 0 });
    assert.deepEqual(
      await coordinator.read.observation([31337n, factoryVault]),
      observation,
    );
  } finally {
    await relay.close();
  }
});
