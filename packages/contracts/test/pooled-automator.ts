import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  encodeAbiParameters,
  isAddressEqual,
  keccak256,
  parseEther,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
} from 'viem';
import {
  derivedPooledMerchant,
  parsePooledDeployment,
} from '@reactive402/shared/pooled';
import { createLocalRelay } from '../scripts/pooled-relay.js';
import { poolFixture } from '../test-support/pooled-transport.js';
import {
  directionFor as tsDirectionFor,
  feeAmounts as tsFeeAmounts,
  localPricing,
} from '../../../apps/merchant-api/src/pooled-policy.js';

void test('SweepAutomator scarcity pricing and hysteresis match pooled-policy.ts 1:1', async (ctx) => {
  const f = await poolFixture(ctx);
  assert(f.manifest.coordinator.automator);
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );

  const dirs = ['scarce', 'neutral', 'excess'] as const;
  const freeSamples = [
    0n,
    74_999_999n,
    75_000_000n,
    75_000_001n,
    89_999_999n,
    90_000_000n,
    100_000_000n,
    110_000_000n,
    110_000_001n,
    124_999_999n,
    125_000_000n,
    200_000_000n,
  ];
  for (const free of freeSamples) {
    for (const [prevIdx, prevName] of dirs.entries()) {
      const solDir = await automator.read.directionFor([free, prevIdx]);
      const tsDir = tsDirectionFor(free, localPricing.band, prevName);
      assert.equal(
        dirs[solDir],
        tsDir,
        `direction mismatch at ${free}/${prevName}`,
      );
    }
  }

  const grossSamples = [10_000n, 10_001n, 99_999n, 100_000n, 50_000_000n];
  for (const gross of grossSamples) {
    for (const [sIdx, sName] of dirs.entries()) {
      for (const [dIdx, dName] of dirs.entries()) {
        const [opFee, poolFee, netCredit, totalBps] =
          await automator.read.feeAmounts([gross, sIdx, dIdx]);
        const ts = tsFeeAmounts(gross, sName, dName);
        assert.equal(
          opFee,
          ts.operatorFee,
          `opFee ${gross} ${sName}->${dName}`,
        );
        assert.equal(
          poolFee,
          ts.poolFee,
          `poolFee ${gross} ${sName}->${dName}`,
        );
        assert.equal(
          netCredit,
          ts.netCredit,
          `net ${gross} ${sName}->${dName}`,
        );
        assert.equal(totalBps, ts.totalBps, `bps ${gross} ${sName}->${dName}`);
      }
    }
  }
});

void test('SweepAutomator zero-operator enrollment (both orderings), event-driven Sweep, contention queue, and manual unsubscribe', async (ctx) => {
  const f = await poolFixture(ctx);
  const [source, destination] = f.routes;
  assert(source && destination && f.manifest.coordinator.automator);
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  const mandates = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    f.manifest.coordinator.mandates,
  );

  const tmp = mkdtempSync(join(tmpdir(), 'automator-test-'));
  ctx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const connections = new Map([
    [f.manifest.coordinator.chainId, f.cc],
    [source.chainId, source.c],
    [destination.chainId, destination.c],
  ]);
  const relay = await createLocalRelay(
    parsePooledDeployment(JSON.stringify(f.manifest)),
    connections,
    join(tmp, 'relay.sqlite'),
  );
  try {
    async function drain() {
      for (let i = 0; i < 100; i++) {
        const r = await relay.tick();
        assert.equal(r.blocked, 0, 'A local callback is blocked');
        if (!r.delivered) return;
      }
      throw new Error('Local relay did not settle');
    }

    // Fund reserves and seed 100 USDC LP liquidity on both chains.
    await f.coordinator.write.fundReserve({ value: parseEther('0.05') });
    await automator.write.fundReserve({ value: parseEther('0.05') });
    for (const [idx, route] of f.routes.entries()) {
      await route.router.write.fundReserve({ value: parseEther('0.05') });
      await f.deposit(idx, 4, 100_000_000n);
    }
    await drain();
    await f.register.write.closeEpoch();
    await drain();
    await f.register.write.priceEpoch();
    await drain();

    const expiresAt = (await f.client.getBlock()).timestamp + 3600n;
    const makeRule = (vault: Address, recipient: Address) => ({
      poolId: f.manifest.pool.poolId,
      sourceChainId: BigInt(source.chainId),
      sourceVault: vault,
      destinationChainId: BigInt(destination.chainId),
      destinationRecipient: recipient,
      operatorRecipient: f.manifest.operator,
      accumulationThreshold: 100_000n,
      operatingFloor: 0n,
      grossLot: 100_000n,
      minimumNet: 99_000n,
      maximumFee: 1_000n,
      expiresAt,
    });

    // Ordering A: MerchantVaultCreated -> setPolicy (wallet7)
    const w7 = f.accounts[7]!.account;
    const m7 = derivedPooledMerchant(f.manifest.deploymentId, w7.address);
    const c7 = await f.mined(
      source.client,
      await source.router.write.createMerchantVault({ account: w7 }),
    );
    const v7 = parseEventLogs({
      abi: source.router.abi,
      eventName: 'MerchantVaultCreated',
      logs: c7.logs,
    })[0]!.args.vault;
    await drain();
    assert.equal(
      await f.coordinator.read.merchantVaults([
        m7.merchantId,
        BigInt(source.chainId),
      ]),
      zeroAddress,
    );
    await mandates.write.setPolicy(
      [m7.merchantId, 0n, [makeRule(v7, w7.address)]],
      { account: w7 },
    );
    await drain();
    assert(
      isAddressEqual(
        await f.coordinator.read.merchantVaults([
          m7.merchantId,
          BigInt(source.chainId),
        ]),
        v7,
      ),
    );
    assert.equal(
      (await automator.read.trackers([BigInt(source.chainId), v7]))[2],
      true,
    );

    // Ordering B: setPolicy -> MerchantVaultCreated (wallet8)
    const w8 = f.accounts[8]!.account;
    const m8 = derivedPooledMerchant(f.manifest.deploymentId, w8.address);
    const c8 = await f.mined(
      source.client,
      await source.router.write.createMerchantVault({ account: w8 }),
    );
    const v8 = parseEventLogs({
      abi: source.router.abi,
      eventName: 'MerchantVaultCreated',
      logs: c8.logs,
    })[0]!.args.vault;
    await mandates.write.setPolicy(
      [m8.merchantId, 0n, [makeRule(v8, w8.address)]],
      { account: w8 },
    );
    await drain();
    assert(
      isAddressEqual(
        await f.coordinator.read.merchantVaults([
          m8.merchantId,
          BigInt(source.chainId),
        ]),
        v8,
      ),
    );

    // Event-driven Sweep: 9 x 0.01 USDC -> 0 callbacks; 10th -> full Sweep with zero operator txs!
    const beforeCallbacks = await f.system.read.callbacks();
    for (let i = 0; i < 9; i++) {
      await source.token.write.mint([v7, 10_000n]);
      await drain();
    }
    assert.equal(
      await f.system.read.callbacks(),
      beforeCallbacks,
      'Payments 1-9 below threshold should trigger 0 callbacks',
    );
    const beforeDstBalance = await destination.token.read.balanceOf([
      w7.address,
    ]);
    await source.token.write.mint([v7, 10_000n]);
    await drain();
    const afterDstBalance = await destination.token.read.balanceOf([
      w7.address,
    ]);
    assert(
      afterDstBalance > beforeDstBalance,
      '10th payment should trigger autonomous Sweep payout on destination chain',
    );
    assert.equal(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
    );

    // Contention queue: advance past 3s reconcile cooldown, then both w7 and w8 cross threshold before drain
    const tc = await f.cc.viem.getTestClient({ mode: 'hardhat' });
    await tc.increaseTime({ seconds: 5 });
    await tc.mine({ blocks: 1 });
    const b7 = await destination.token.read.balanceOf([w7.address]);
    const b8 = await destination.token.read.balanceOf([w8.address]);
    await source.token.write.mint([v7, 100_000n]);
    await source.token.write.mint([v8, 100_000n]);
    await drain();
    assert((await destination.token.read.balanceOf([w7.address])) > b7);
    assert((await destination.token.read.balanceOf([w8.address])) > b8);

    // Manual unsubscribe: non-owner reverts; owner succeeds and stops tracking
    const w9 = f.accounts[9]!.account;
    await assert.rejects(
      automator.write.unsubscribeMerchant([BigInt(source.chainId)], {
        account: w9,
      }),
    );
    await assert.rejects(
      automator.write.unsubscribeVault([BigInt(source.chainId), v7], {
        account: w8,
      }),
    );
    const unsubBefore = await f.system.read.unsubscriptions();
    await automator.write.unsubscribeMerchant([BigInt(source.chainId)], {
      account: w7,
    });
    assert.equal(await f.system.read.unsubscriptions(), unsubBefore + 1n);
    assert.equal(
      (await automator.read.trackers([BigInt(source.chainId), v7]))[2],
      false,
    );
    const cbAfterUnsub = await f.system.read.callbacks();
    await source.token.write.mint([v7, 100_000n]);
    await drain();
    assert.equal(await f.system.read.callbacks(), cbAfterUnsub);
  } finally {
    await relay.close();
  }
});

void test('SweepAutomator security: non-system react reverts and forged logs are ignored', async (ctx) => {
  const f = await poolFixture(ctx);
  const [source] = f.routes;
  assert(source && f.manifest.coordinator.automator);
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  const w9 = f.accounts[9]!.account;
  const fakeRecord = {
    chainId: BigInt(source.chainId),
    contractAddress: w9.address,
    topic0: BigInt(
      keccak256(
        encodeAbiParameters(
          [{ type: 'string' }],
          ['MerchantVaultCreated(bytes32,address,address)'],
        ),
      ),
    ),
    topic1: 1n,
    topic2: BigInt(w9.address),
    topic3: 0n,
    data: encodeAbiParameters([{ type: 'address' }], [w9.address]),
    blockNumber: 1n,
    blockHash: 1n,
    txHash: 1n,
    logIndex: 0n,
    opCode: 3n,
  };
  await assert.rejects(automator.write.react([fakeRecord], { account: w9 }));
  // Forged router address relayed by system is safely ignored
  await f.system.write.relay([automator.address, fakeRecord]);
  assert.equal(
    await automator.read.discoveredVault([
      derivedPooledMerchant(f.manifest.deploymentId, w9.address).merchantId,
      BigInt(source.chainId),
    ]),
    zeroAddress,
  );
});
