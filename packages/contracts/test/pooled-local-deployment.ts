import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NetworkConnection } from 'hardhat/types/network';
import { isAddressEqual } from 'viem';
import { network } from 'hardhat';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };
import { deployPooledLocal } from '../scripts/pooled-local.js';

void test('local deployment produces separate custody, registered makers and receipt-backed chain identities', async (t) => {
  const chains: NetworkConnection[] = [];
  for (const { name } of profile.networks) {
    const c = await network.create(name);
    t.after(() => c.close());
    chains.push(c);
  }
  const [base, uni, coordinator] = chains;
  assert(base && uni && coordinator);
  await assert.rejects(
    deployPooledLocal({
      coordinatorChain: base,
      paymentChains: [uni, coordinator],
    }),
    /Wrong local deployment/,
  );
  const manifest = await deployPooledLocal({
    coordinatorChain: coordinator,
    paymentChains: [base, uni],
  });
  const contract = await coordinator.viem.getContractAt(
    'PooledCoordinator',
    manifest.coordinator.address,
  );
  assert.equal(await contract.read.deploymentId(), manifest.deploymentId);
  assert(isAddressEqual(await contract.read.operator(), manifest.operator));
  for (const route of manifest.routes) {
    const chain: NetworkConnection =
      route.chainId === profile.pool.chainIds[0] ? base : uni;
    const token = await chain.viem.getContractAt(
      'AuthorizationToken',
      route.token,
    );
    const pool = await chain.viem.getContractAt('PoolVault', route.poolVault);
    assert.equal(await pool.read.poolId(), manifest.pool.poolId);
    assert(isAddressEqual(await pool.read.token(), token.address));
    for (const who of manifest.providers)
      assert.equal(await pool.read.makers([who]), true);
    assert.equal(
      new Set([route.poolVault, ...route.merchantVaults.map((v) => v.vault)])
        .size,
      3,
    );
    const correctiveVault = await chain.viem.getContractAt(
      'Vault',
      route.correctiveVault,
    );
    assert(
      isAddressEqual(
        await correctiveVault.read.owner(),
        manifest.correctiveParticipant.owner,
      ),
    );
    assert.equal(
      route.merchantVaults.some((v) =>
        isAddressEqual(v.vault, route.correctiveVault),
      ),
      false,
    );
    for (const { merchantId, vault } of route.merchantVaults) {
      const merchant = manifest.merchants.find(
        (m) => m.merchantId === merchantId,
      );
      assert(merchant);
      const custody = await chain.viem.getContractAt('Vault', vault);
      assert(isAddressEqual(await custody.read.owner(), merchant.owner));
      assert(isAddressEqual(await custody.read.router(), route.router));
    }
  }
});
