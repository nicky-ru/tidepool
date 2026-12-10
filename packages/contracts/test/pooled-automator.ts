import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import {
  decodeFunctionData,
  encodeAbiParameters,
  isAddressEqual,
  keccak256,
  parseEther,
  parseEventLogs,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import {
  derivedPooledMerchant,
  parsePooledDeployment,
} from '@reactive402/shared/pooled';
import { createLocalRelay } from '../scripts/pooled-relay.js';
import { drainQueuedSweep } from '../scripts/pooled-sweep-keeper.js';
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
  const [rawSource, rawDestination] = f.routes;
  assert(rawSource && rawDestination && f.manifest.coordinator.automator);
  const source = rawSource;
  const destination = rawDestination;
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

async function setupAutomatorEnv(
  ctx: TestContext,
  sourceIndex = 0,
  liquidity = 100_000_000n,
) {
  const f = await poolFixture(ctx);
  const rawSource = f.routes[sourceIndex];
  const rawDestination = f.routes[1 - sourceIndex];
  assert(rawSource && rawDestination && f.manifest.coordinator.automator);
  const source = rawSource;
  const destination = rawDestination;
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  const mandates = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    f.manifest.coordinator.mandates,
  );

  await f.coordinator.write.fundReserve({ value: parseEther('0.05') });
  await automator.write.fundReserve({ value: parseEther('0.05') });
  for (const [idx, route] of f.routes.entries()) {
    await route.router.write.fundReserve({ value: parseEther('0.05') });
    await f.deposit(idx, 4, liquidity);
  }
  await f.epoch();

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

  const transferSig = toEventSelector('Transfer(address,address,uint256)');
  const vaultCreatedSig = toEventSelector(
    'MerchantVaultCreated(bytes32,address,address)',
  );
  const evidenceSig = toEventSelector(
    'Evidence(bytes32,address,address,bytes32,uint8,bytes)',
  );

  async function relayTo(
    target: Address,
    route: typeof source,
    receipt: TransactionReceipt,
    selectors: Set<Hex>,
    gas?: bigint,
  ) {
    const out: TransactionReceipt[] = [];
    for (const log of receipt.logs) {
      const [a, b, c, d] = log.topics;
      if (!a || !selectors.has(a)) continue;
      assert(
        log.blockHash &&
          log.transactionHash &&
          log.logIndex !== null &&
          log.blockNumber !== null,
      );
      out.push(
        await f.confirmed(
          await f.system.write.relay(
            [
              target,
              {
                chainId: BigInt(route.chainId),
                contractAddress: log.address,
                topic0: BigInt(a),
                topic1: BigInt(b ?? 0),
                topic2: BigInt(c ?? 0),
                topic3: BigInt(d ?? 0),
                data: log.data,
                blockNumber: log.blockNumber,
                blockHash: BigInt(log.blockHash),
                txHash: BigInt(log.transactionHash),
                logIndex: BigInt(log.logIndex),
                opCode: 1n,
              },
            ],
            gas === undefined ? {} : { gas },
          ),
        ),
      );
    }
    return out;
  }

  async function drainFrom(seedReceipts: TransactionReceipt[], gas?: bigint) {
    const queue = [...seedReceipts];
    let deliveries = 0;
    for (let i = 0; i < queue.length; ++i) {
      for (const request of f.continuations(queue[i]!)) {
        assert(deliveries++ < 40, 'bounded automator callback convergence');
        queue.push(await f.deliverContinuation(request));
      }
      for (const request of f.requests(queue[i]!)) {
        assert(deliveries++ < 40, 'bounded automator callback convergence');
        const delivered = await f.deliver(request);
        queue.push(...(await f.observeReceipts(request.route, delivered, gas)));
      }
    }
  }

  async function createVaultAndRelay(accountIndex: number) {
    const wallet = f.accounts[accountIndex]!.account;
    const merchant = derivedPooledMerchant(
      f.manifest.deploymentId,
      wallet.address,
    );
    const created = await f.mined(
      source.client,
      await source.router.write.createMerchantVault({ account: wallet }),
    );
    const vault = parseEventLogs({
      abi: source.router.abi,
      eventName: 'MerchantVaultCreated',
      logs: created.logs,
    })[0]!.args.vault;
    await relayTo(
      automator.address,
      source,
      created,
      new Set([vaultCreatedSig]),
    );
    return { wallet, merchant, vault, created };
  }

  async function advanceTime(seconds: number) {
    for (const conn of [f.cc, source.c, destination.c]) {
      const tc = await conn.viem.getTestClient({ mode: 'hardhat' });
      await tc.increaseTime({ seconds });
      await tc.mine({ blocks: 1 });
    }
  }

  function decodeSnapshotVault(payload: Hex) {
    const decoded = decodeFunctionData({
      abi: source.router.abi,
      data: payload,
    });
    assert.equal(decoded.functionName, 'snapshot');
    return decoded.args[1];
  }

  return {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    vaultCreatedSig,
    evidenceSig,
    relayTo,
    drainFrom,
    createVaultAndRelay,
    advanceTime,
    decodeSnapshotVault,
  };
}

void test('SweepAutomator enrollment emits 1 callback and tight-gas setPolicy OOG recovers via syncMerchant', async (ctx) => {
  const env = await setupAutomatorEnv(ctx);
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    drainFrom,
    createVaultAndRelay,
    decodeSnapshotVault,
  } = env;

  // 1) Normal enrollment emits exactly 1 snapshot callback (gen=1, 0 pool callbacks)
  const a = await createVaultAndRelay(7);
  const policyReceipt = await f.confirmed(
    await mandates.write.setPolicy(
      [a.merchant.merchantId, 0n, [makeRule(a.vault, a.wallet.address)]],
      { account: a.wallet },
    ),
  );
  const reqs = f.requests(policyReceipt);
  assert.equal(reqs.length, 1, 'setPolicy enrollment must emit 1 callback');
  assert.equal(reqs[0]!.method, 'snapshot');
  assert.equal(reqs[0]!.route.chainId, source.chainId);
  assert(
    isAddressEqual(decodeSnapshotVault(reqs[0]!.payload), a.vault),
    'Single callback must target merchant vault only',
  );
  assert.equal(
    (
      await f.coordinator.read.observation([BigInt(source.chainId), a.vault])
    )[3],
    1n,
    'Vault observation generation must remain 1',
  );
  await drainFrom([policyReceipt]);

  // 2) Tight-gas setPolicy OOGs onPolicyUpdated (leaving vault unenrolled), then syncMerchant recovers
  const b = await createVaultAndRelay(8);
  const fullPolicyEst = await f.client.estimateContractGas({
    address: mandates.address,
    abi: mandates.abi,
    functionName: 'setPolicy',
    args: [b.merchant.merchantId, 0n, [makeRule(b.vault, b.wallet.address)]],
    account: b.wallet,
  });
  // Estimate includes onPolicyUpdated; subtract 80k so outer setPolicy succeeds while onPolicyUpdated OOGs inside try/catch
  const tightPolicyReceipt = await f.confirmed(
    await mandates.write.setPolicy(
      [b.merchant.merchantId, 0n, [makeRule(b.vault, b.wallet.address)]],
      { account: b.wallet, gas: fullPolicyEst - 80_000n },
    ),
  );
  assert.equal(f.requests(tightPolicyReceipt).length, 0);
  assert.equal(await mandates.read.revision([b.merchant.merchantId]), 1n);
  assert.equal(
    await f.coordinator.read.merchantVaults([
      b.merchant.merchantId,
      BigInt(source.chainId),
    ]),
    zeroAddress,
  );
  assert.equal(
    (await automator.read.trackers([BigInt(source.chainId), b.vault]))[2],
    false,
  );

  // Permissionless syncMerchant from an unrelated account recovers enrollment & subscription
  const stranger = f.accounts[9]!.account;
  const syncReceipt = await f.confirmed(
    await automator.write.syncMerchant([b.merchant.merchantId], {
      account: stranger,
    }),
  );
  const syncReqs = f.requests(syncReceipt);
  assert.equal(syncReqs.length, 1);
  assert.equal(syncReqs[0]!.method, 'snapshot');
  assert(
    isAddressEqual(
      await f.coordinator.read.merchantVaults([
        b.merchant.merchantId,
        BigInt(source.chainId),
      ]),
      b.vault,
    ),
  );
  assert.equal(
    (await automator.read.trackers([BigInt(source.chainId), b.vault]))[2],
    true,
  );
  await drainFrom([syncReceipt]);

  // Verify recovered merchant sweeps autonomously on threshold mint
  const beforeDst = await destination.token.read.balanceOf([b.wallet.address]);
  const mintReceipt = await f.mined(
    source.client,
    await source.token.write.mint([b.vault, 100_000n]),
  );
  const relayReceipts = await env.relayTo(
    automator.address,
    source,
    mintReceipt,
    new Set([transferSig]),
  );
  await drainFrom(relayReceipts);
  assert(
    (await destination.token.read.balanceOf([b.wallet.address])) > beforeDst,
  );
});

void test('SweepAutomator caps snapshot work at 900k and opens through an authenticated Lasna callback', async (ctx) => {
  const env = await setupAutomatorEnv(ctx, 1, 10_000_000n);
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    evidenceSig,
    relayTo,
    drainFrom,
    createVaultAndRelay,
    advanceTime,
    decodeSnapshotVault,
  } = env;

  const m = await createVaultAndRelay(7);
  const policyReceipt = await f.confirmed(
    await mandates.write.setPolicy(
      [m.merchant.merchantId, 0n, [makeRule(m.vault, m.wallet.address)]],
      { account: m.wallet },
    ),
  );
  await drainFrom([policyReceipt]);

  const permutations: readonly ('merchant' | 'srcPool' | 'dstPool')[][] = [
    ['merchant', 'srcPool', 'dstPool'],
    ['merchant', 'dstPool', 'srcPool'],
    ['srcPool', 'merchant', 'dstPool'],
    ['srcPool', 'dstPool', 'merchant'],
    ['dstPool', 'merchant', 'srcPool'],
    ['dstPool', 'srcPool', 'merchant'],
  ];

  for (const order of permutations) {
    // Make poolObservedAt stale (> 120s freshnessSeconds)
    await advanceTime(125);

    const beforeDst = await destination.token.read.balanceOf([
      m.wallet.address,
    ]);
    const mintReceipt = await f.mined(
      source.client,
      await source.token.write.mint([m.vault, 100_000n]),
    );
    const relayReceipts = await relayTo(
      automator.address,
      source,
      mintReceipt,
      new Set([transferSig]),
    );
    const reqs = relayReceipts.flatMap((r) => f.requests(r));
    assert.equal(reqs.length, 3, `[CB:3] expected for ${order.join(',')}`);

    const reqByKind = new Map<
      'merchant' | 'srcPool' | 'dstPool',
      (typeof reqs)[number]
    >();
    for (const q of reqs) {
      assert.equal(q.method, 'snapshot');
      const v = decodeSnapshotVault(q.payload);
      if (q.route.chainId === source.chainId && isAddressEqual(v, m.vault))
        reqByKind.set('merchant', q);
      else if (
        q.route.chainId === source.chainId &&
        isAddressEqual(v, source.poolVault)
      )
        reqByKind.set('srcPool', q);
      else if (
        q.route.chainId === destination.chainId &&
        isAddressEqual(v, destination.poolVault)
      )
        reqByKind.set('dstPool', q);
      else
        throw new Error(`Unexpected snapshot target ${q.route.chainId}:${v}`);
    }
    assert.equal(reqByKind.size, 3);

    const deliveredByKind = {
      merchant: await f.deliver(reqByKind.get('merchant')!),
      srcPool: await f.deliver(reqByKind.get('srcPool')!),
      dstPool: await f.deliver(reqByKind.get('dstPool')!),
    };
    const routeByKind = {
      merchant: source,
      srcPool: source,
      dstPool: destination,
    };

    const seen = new Set<string>();
    let step3Receipts: TransactionReceipt[] = [];
    for (let idx = 0; idx < order.length; ++idx) {
      const kind = order[idx]!;
      seen.add(kind);
      const receipts = await relayTo(
        f.coordinator.address,
        routeByKind[kind],
        deliveredByKind[kind],
        new Set([evidenceSig]),
        900_000n,
      );
      if (idx < 2) {
        assert.equal(
          receipts.flatMap((r) => f.requests(r)).length,
          0,
          `Intermediate snapshot ${kind} in ${order.join(',')} must fire 0 duplicate reconciles`,
        );
        assert.equal(receipts.flatMap(f.continuations).length, 0);
        if (seen.has('merchant')) {
          assert(
            (await automator.read.queueHead()) <
              (await automator.read.queueTail()),
            `Vault must stay queued after ${kind} in ${order.join(',')}`,
          );
        }
      } else {
        step3Receipts = receipts;
      }
    }

    assert(
      (await automator.read.queueHead()) < (await automator.read.queueTail()),
      'Work must stay queued to survive continuation delivery failure',
    );
    assert.equal(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
    );
    assert.equal(step3Receipts.flatMap(f.requests).length, 0);
    const requests = step3Receipts.flatMap(f.continuations);
    assert.equal(requests.length, 1);
    const continuation = requests[0]!;
    assert.equal(continuation.gasLimit, 1_700_000n);
    const decoded = decodeFunctionData({
      abi: automator.abi,
      data: continuation.payload,
    });
    assert.equal(decoded.functionName, 'continueSweep');
    const [, nonce] = decoded.args;
    await assert.rejects(
      automator.write.continueSweep([automator.address, nonce]),
    );
    await assert.rejects(
      f.system.write.deliver([continuation.recipient, continuation.payload]),
    );

    await assert.rejects(
      f.deliverContinuation({ ...continuation, gasLimit: 500_000n }),
    );
    assert(
      (await automator.read.queueHead()) < (await automator.read.queueTail()),
      'Failed continuation delivery must leave the work queued',
    );
    assert.equal(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
    );
    const opened = await f.deliverContinuation(continuation);
    assert.notEqual(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
    );
    const prepares = f.requests(opened);
    assert.deepEqual(
      prepares.map((request) => request.route.chainId).sort(),
      [source.chainId, destination.chainId].sort(),
    );
    assert(prepares.every((request) => request.method === 'prepareStanding'));
    await drainFrom([opened], 900_000n);
    assert.equal(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
    );
    assert(
      (await destination.token.read.balanceOf([m.wallet.address])) ===
        beforeDst + 99_700n,
    );
    assert.equal(await source.token.read.balanceOf([m.vault]), 0n);
    const replay = await f.deliverContinuation(continuation);
    assert.equal(f.requests(replay).length, 0);
    assert.equal(f.continuations(replay).length, 0);
  }
});

void test('SweepAutomator settles the existing Unichain vault balance without another deposit', async (ctx) => {
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    drainFrom,
    createVaultAndRelay,
    advanceTime,
  } = await setupAutomatorEnv(ctx, 1, 10_000_000n);
  const m = await createVaultAndRelay(7);
  const rule = {
    ...makeRule(m.vault, m.wallet.address),
    accumulationThreshold: 200_000n,
    operatingFloor: 100_000n,
    grossLot: 200_000n,
    minimumNet: 190_000n,
    maximumFee: 10_000n,
  };
  const beforeDst = await destination.token.read.balanceOf([m.wallet.address]);
  const policy = await f.confirmed(
    await mandates.write.setPolicy([m.merchant.merchantId, 0n, [rule]], {
      account: m.wallet,
    }),
  );
  await drainFrom([policy], 900_000n);
  await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 850_000n]),
  );
  await advanceTime(125);
  const sync = await f.confirmed(
    await automator.write.syncMerchant([m.merchant.merchantId]),
  );

  await drainFrom([sync], 900_000n);

  assert.equal(await automator.read.autoIntentNonce(), 3n);
  assert.equal(await source.token.read.balanceOf([m.vault]), 250_000n);
  assert.equal(
    await destination.token.read.balanceOf([m.wallet.address]),
    beforeDst + 3n * 199_400n,
  );
  assert.equal(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );
});

void test('Sweep keeper settles a new Unichain payment when the Lasna self-callback is not delivered', async (ctx) => {
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    drainFrom,
    createVaultAndRelay,
    relayTo,
    transferSig,
    advanceTime,
  } = await setupAutomatorEnv(ctx, 1, 10_000_000n);
  const merchant = await createVaultAndRelay(7);
  const payer = source.accounts[6]!.account;
  const wallet = f.accounts[8]!;
  assert.notEqual(wallet.account.address, f.manifest.operator);
  assert.notEqual(wallet.account.address, merchant.wallet.address);

  const rule = {
    ...makeRule(merchant.vault, merchant.wallet.address),
    accumulationThreshold: 200_000n,
    operatingFloor: 100_000n,
    grossLot: 200_000n,
    minimumNet: 190_000n,
    maximumFee: 10_000n,
  };
  await f.mined(
    source.client,
    await source.token.write.mint([merchant.vault, 100_000n]),
  );
  const policy = await f.confirmed(
    await mandates.write.setPolicy([merchant.merchant.merchantId, 0n, [rule]], {
      account: merchant.wallet,
    }),
  );
  await drainFrom([policy], 900_000n);
  const runKeeper = () =>
    drainQueuedSweep({
      client: f.client,
      wallet,
      automator: automator.address,
      coordinator: f.coordinator.address,
      poolId: f.manifest.pool.poolId,
      shareRegister: f.register.address,
    });
  assert.equal(await runKeeper(), undefined);
  await advanceTime(125);

  await f.mined(
    source.client,
    await source.token.write.mint([payer.address, 250_000n]),
  );
  const payment = await f.mined(
    source.client,
    await source.token.write.transfer([merchant.vault, 250_000n], {
      account: payer,
    }),
  );
  const observedPayment = await relayTo(
    automator.address,
    source,
    payment,
    new Set([transferSig]),
    900_000n,
  );
  const snapshotRequests = observedPayment.flatMap(f.requests);
  assert.equal(
    snapshotRequests.length,
    3,
    'Refresh merchant and both stale pools',
  );
  const observedSnapshot: TransactionReceipt[] = [];
  for (const snapshot of snapshotRequests) {
    assert.equal(snapshot.method, 'snapshot');
    observedSnapshot.push(
      ...(await f.observeReceipts(
        snapshot.route,
        await f.deliver(snapshot),
        900_000n,
      )),
    );
  }
  const undelivered = observedSnapshot.flatMap(f.continuations);
  assert.equal(undelivered.length, 1);
  assert.equal(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );

  const opened = await runKeeper();
  assert(
    opened,
    'Queued work should submit a permissionless Lasna transaction',
  );
  assert(isAddressEqual(opened.from, wallet.account.address));
  const [event] = parseEventLogs({
    abi: automator.abi,
    eventName: 'AutoSweepOpened',
    logs: opened.logs,
  });
  assert(event);
  const { matchId, grossDebit, netCredit } = event.args;
  assert.equal(grossDebit, 200_000n);
  assert.equal(netCredit, 199_400n);
  assert.equal(
    await runKeeper(),
    undefined,
    'Do not interfere with an active match',
  );

  const requests = f.requests(opened);
  const settlement: TransactionReceipt[] = [];
  for (let i = 0; i < requests.length; i++) {
    assert(i < 16, 'bounded cross-chain settlement');
    const request = requests[i]!;
    const receipts = await f.observeReceipts(
      request.route,
      await f.deliver(request),
      900_000n,
    );
    settlement.push(...receipts);
    requests.push(...receipts.flatMap(f.requests));
  }
  const finalized = parseEventLogs({
    abi: f.coordinator.abi,
    eventName: 'MatchFinalized',
    logs: settlement.flatMap((receipt) => receipt.logs),
  });
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0]!.args.matchId, matchId);
  assert.deepEqual(await f.coordinator.read.matchStatus([matchId]), [
    1,
    5,
    5,
    true,
    true,
  ]);
  assert.equal(await source.token.read.balanceOf([merchant.vault]), 150_000n);
  assert.equal(
    await destination.token.read.balanceOf([merchant.wallet.address]),
    199_400n,
  );
  assert.equal(await runKeeper(), undefined);
  const late = await f.deliverContinuation(undelivered[0]!);
  assert.equal(f.requests(late).length, 0);
  assert.equal(await automator.read.autoIntentNonce(), 1n);
});

void test('SweepAutomator deduplicates rapid in-flight payments and bypasses cooldown for threshold crossing after completed snapshot', async (ctx) => {
  const env = await setupAutomatorEnv(ctx);
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    relayTo,
    drainFrom,
    createVaultAndRelay,
    advanceTime,
  } = env;

  // 3a) Rapid payment in-flight dedup while gen-1 snapshot is pending
  const a = await createVaultAndRelay(7);
  const policyA = await f.confirmed(
    await mandates.write.setPolicy(
      [a.merchant.merchantId, 0n, [makeRule(a.vault, a.wallet.address)]],
      { account: a.wallet },
    ),
  );
  const enrollReqs = f.requests(policyA);
  assert.equal(enrollReqs.length, 1);
  assert.equal(
    (
      await f.coordinator.read.observation([BigInt(source.chainId), a.vault])
    )[3],
    1n,
  );

  // Payment 1 while gen-1 pending -> 0 extra callbacks
  const p1 = await f.mined(
    source.client,
    await source.token.write.mint([a.vault, 50_000n]),
  );
  const r1 = await relayTo(
    automator.address,
    source,
    p1,
    new Set([transferSig]),
  );
  assert.equal(r1.flatMap((r) => f.requests(r)).length, 0);

  // Payment 2 4s later while gen-1 still pending -> 0 extra callbacks, gen stays 1
  await advanceTime(4);
  const p2 = await f.mined(
    source.client,
    await source.token.write.mint([a.vault, 50_000n]),
  );
  const r2 = await relayTo(
    automator.address,
    source,
    p2,
    new Set([transferSig]),
  );
  assert.equal(r2.flatMap((r) => f.requests(r)).length, 0);
  assert.equal(
    (
      await f.coordinator.read.observation([BigInt(source.chainId), a.vault])
    )[3],
    1n,
  );

  // Deliver pending gen-1 snapshot -> Sweep opens & finalizes for the 100k accumulated
  const beforeDstA = await destination.token.read.balanceOf([a.wallet.address]);
  await drainFrom([policyA]);
  assert(
    (await destination.token.read.balanceOf([a.wallet.address])) > beforeDstA,
  );

  // 3b) Sub-threshold -> threshold payment 1s after completed snapshot reconciles immediately
  const b = await createVaultAndRelay(8);
  const policyB = await f.confirmed(
    await mandates.write.setPolicy(
      [b.merchant.merchantId, 0n, [makeRule(b.vault, b.wallet.address)]],
      { account: b.wallet },
    ),
  );
  await drainFrom([policyB]);

  const subMint = await f.mined(
    source.client,
    await source.token.write.mint([b.vault, 90_000n]),
  );
  await relayTo(automator.address, source, subMint, new Set([transferSig]));
  // Sync sub-threshold observation so ready=true, srcCash=90k, lastReconcileAt=now
  const syncB = await f.confirmed(
    await automator.write.syncMerchant([b.merchant.merchantId]),
  );
  await drainFrom([syncB]);
  assert.equal(
    (
      await f.coordinator.read.observation([BigInt(source.chainId), b.vault])
    )[1],
    90_000n,
  );

  // Advance only 1s (< 3s RECONCILE_COOLDOWN) and send threshold-crossing 10k payment
  await advanceTime(1);
  const beforeDstB = await destination.token.read.balanceOf([b.wallet.address]);
  const crossMint = await f.mined(
    source.client,
    await source.token.write.mint([b.vault, 10_000n]),
  );
  const crossRelay = await relayTo(
    automator.address,
    source,
    crossMint,
    new Set([transferSig]),
  );
  const crossReqs = crossRelay.flatMap((r) => f.requests(r));
  assert.equal(
    crossReqs.length,
    1,
    'Threshold-crossing payment 1s after snapshot must trigger immediate reconcile',
  );
  await drainFrom(crossRelay);
  assert(
    (await destination.token.read.balanceOf([b.wallet.address])) > beforeDstB,
  );
});

void test('SweepAutomator preserves mid-match incoming payment after decide(COMMIT) and opens Match 2 on MatchFinalized', async (ctx) => {
  const env = await setupAutomatorEnv(ctx);
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    relayTo,
    drainFrom,
    createVaultAndRelay,
  } = env;

  const m = await createVaultAndRelay(7);
  const policyReceipt = await f.confirmed(
    await mandates.write.setPolicy(
      [m.merchant.merchantId, 0n, [makeRule(m.vault, m.wallet.address)]],
      { account: m.wallet },
    ),
  );
  await drainFrom([policyReceipt]);

  const beforeDst = await destination.token.read.balanceOf([m.wallet.address]);

  // Mint 100k -> snapshot -> Match 1 opens (prepareStanding callbacks)
  const mint1 = await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 100_000n]),
  );
  const mint1Relay = await relayTo(
    automator.address,
    source,
    mint1,
    new Set([transferSig]),
  );
  const snapReqs = mint1Relay.flatMap((r) => f.requests(r));
  assert.equal(snapReqs.length, 1);
  const snapDelivered = await f.deliver(snapReqs[0]!);
  const continuationReceipts = await f.observeReceipts(
    snapReqs[0]!.route,
    snapDelivered,
  );
  const continuations = continuationReceipts.flatMap(f.continuations);
  assert.equal(continuations.length, 1);
  const openReqs = f.requests(await f.deliverContinuation(continuations[0]!));
  assert.equal(openReqs.length, 2); // prepareStanding on source & destination
  assert.equal(await automator.read.autoIntentNonce(), 1n);

  // Deliver both prepareStanding -> coordinator emits decide(COMMIT) for source & destination
  const decideReqs = [];
  for (const q of openReqs) {
    decideReqs.push(...(await f.observe(q.route, await f.deliver(q))));
  }
  assert.equal(decideReqs.length, 2);
  const srcDecide = decideReqs.find((q) => q.route.chainId === source.chainId)!;
  const dstDecide = decideReqs.find(
    (q) => q.route.chainId === destination.chainId,
  )!;

  // Deliver source decide(COMMIT) -> emits VaultSnapshot(g=0) at snapBlock B1
  const srcDecideDelivered = await f.deliver(srcDecide);
  await f.observe(srcDecide.route, srcDecideDelivered);
  assert.notEqual(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );

  // Mint another 100k mid-match at block B2 > B1 -> queued with pendingIncoming preserved
  const mint2 = await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 100_000n]),
  );
  await relayTo(automator.address, source, mint2, new Set([transferSig]));
  assert.equal(
    (await automator.read.trackers([BigInt(source.chainId), m.vault]))[3],
    100_000n,
  );

  // Finish Match 1: destination decide + allocateSource -> MatchFinalized triggers Match 2 reconcile!
  const dstObserved = await f.observe(
    dstDecide.route,
    await f.deliver(dstDecide),
  );
  const afterMidMatchBalance = await destination.token.read.balanceOf([
    m.wallet.address,
  ]);
  assert(afterMidMatchBalance > beforeDst);

  // dstObserved contains allocateSource callback
  for (const q of dstObserved) {
    const d = await f.deliver(q);
    const nextReceipts = await f.observeReceipts(q.route, d);
    assert.equal(
      nextReceipts.flatMap(f.continuations).length,
      1,
      'MatchFinalized must resume processing of preserved pendingIncoming',
    );
    await drainFrom(nextReceipts);
  }

  assert.equal(await automator.read.autoIntentNonce(), 2n);
  assert.equal(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );
  assert(
    (await destination.token.read.balanceOf([m.wallet.address])) >
      afterMidMatchBalance,
    'Match 2 must open and pay destination automatically',
  );
});

void test('SweepAutomator queues on transient gating/pause with auto-drain on applyEpoch/drainQueue and never loops on permanent fee rejection', async (ctx) => {
  const env = await setupAutomatorEnv(ctx);
  const {
    f,
    source,
    destination,
    automator,
    mandates,
    makeRule,
    transferSig,
    relayTo,
    drainFrom,
    createVaultAndRelay,
  } = env;

  const m = await createVaultAndRelay(7);
  const policyReceipt = await f.confirmed(
    await mandates.write.setPolicy(
      [m.merchant.merchantId, 0n, [makeRule(m.vault, m.wallet.address)]],
      { account: m.wallet },
    ),
  );
  await drainFrom([policyReceipt]);

  // 5a) Epoch gating queues vault; applyEpoch auto-drains via PooledCoordinator g==0 notification
  const closeReceipt = await f.confirmed(await f.register.write.closeEpoch());
  await drainFrom([closeReceipt]);
  assert.equal(await f.register.read.gated(), true);

  const gatedMint = await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 100_000n]),
  );
  await relayTo(automator.address, source, gatedMint, new Set([transferSig]));
  assert(
    (await automator.read.queueHead()) < (await automator.read.queueTail()),
  );

  const beforeGatedDst = await destination.token.read.balanceOf([
    m.wallet.address,
  ]);
  const priceReceipt = await f.confirmed(await f.register.write.priceEpoch());
  await drainFrom([priceReceipt]);
  assert.equal(await f.register.read.gated(), false);
  assert.equal(
    await automator.read.queueHead(),
    await automator.read.queueTail(),
  );
  assert(
    (await destination.token.read.balanceOf([m.wallet.address])) >
      beforeGatedDst,
    'applyEpoch must auto-drain queued vault and open Sweep',
  );

  // 5b) Pool pause queues vault; unpause + permissionless drainQueue() opens Sweep
  await f.confirmed(
    await f.coordinator.write.setPaused([f.manifest.pool.poolId, true]),
  );
  const pausedMint = await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 100_000n]),
  );
  await relayTo(automator.address, source, pausedMint, new Set([transferSig]));
  assert(
    (await automator.read.queueHead()) < (await automator.read.queueTail()),
  );
  assert.equal(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );

  await f.confirmed(
    await f.coordinator.write.setPaused([f.manifest.pool.poolId, false]),
  );
  const beforePausedDst = await destination.token.read.balanceOf([
    m.wallet.address,
  ]);
  const drainReceipt = await f.confirmed(
    await automator.write.drainQueue({ account: f.accounts[9]!.account }),
  );
  await drainFrom([drainReceipt]);
  assert(
    (await destination.token.read.balanceOf([m.wallet.address])) >
      beforePausedDst,
  );

  // 5c) Permanent fee rejection (maximumFee = 1) never enqueues and never loops
  const impossibleRule = {
    ...makeRule(m.vault, m.wallet.address),
    maximumFee: 1n,
  };
  const rev2Receipt = await f.confirmed(
    await mandates.write.setPolicy(
      [m.merchant.merchantId, 1n, [impossibleRule]],
      { account: m.wallet },
    ),
  );
  assert.equal(f.requests(rev2Receipt).length, 0);

  const rejectMint = await f.mined(
    source.client,
    await source.token.write.mint([m.vault, 100_000n]),
  );
  const rejectRelay = await relayTo(
    automator.address,
    source,
    rejectMint,
    new Set([transferSig]),
  );
  await drainFrom(rejectRelay);
  assert.equal(
    await automator.read.queueHead(),
    await automator.read.queueTail(),
    'Permanent quote rejection must not enqueue vault',
  );
  assert.equal(
    await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
    zeroHash,
  );
  const cbBefore = await f.system.read.callbacks();
  await f.confirmed(await automator.write.drainQueue());
  assert.equal(await f.system.read.callbacks(), cbBefore);
});

void test('SweepAutomator unregisterRouteSubscription requires admin and unsubscribes route', async (ctx) => {
  const { f, source, automator } = await setupAutomatorEnv(ctx);
  const stranger = f.accounts[9]!.account;

  await assert.rejects(
    automator.write.unregisterRouteSubscription([BigInt(source.chainId)], {
      account: stranger,
    }),
  );
  await assert.rejects(automator.write.unregisterRouteSubscription([999_999n]));

  const unsubBefore = await f.system.read.unsubscriptions();
  const receipt = await f.confirmed(
    await automator.write.unregisterRouteSubscription([BigInt(source.chainId)]),
  );
  assert.equal(await f.system.read.unsubscriptions(), unsubBefore + 1n);
  const events = parseEventLogs({
    abi: automator.abi,
    eventName: 'RouteUnsubscribed',
    logs: receipt.logs,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]!.args.chainId, BigInt(source.chainId));
});
