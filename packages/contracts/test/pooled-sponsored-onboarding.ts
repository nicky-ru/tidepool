import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  hashTypedData,
  isAddressEqual,
  parseEther,
  parseEventLogs,
  toEventSelector,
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

const SET_POLICY_TYPES = {
  SourceRule: [
    { name: 'poolId', type: 'bytes32' },
    { name: 'sourceChainId', type: 'uint256' },
    { name: 'sourceVault', type: 'address' },
    { name: 'destinationChainId', type: 'uint256' },
    { name: 'destinationRecipient', type: 'address' },
    { name: 'operatorRecipient', type: 'address' },
    { name: 'accumulationThreshold', type: 'uint256' },
    { name: 'operatingFloor', type: 'uint256' },
    { name: 'grossLot', type: 'uint256' },
    { name: 'minimumNet', type: 'uint256' },
    { name: 'maximumFee', type: 'uint256' },
    { name: 'expiresAt', type: 'uint256' },
  ],
  SetPolicy: [
    { name: 'deploymentId', type: 'bytes32' },
    { name: 'merchant', type: 'bytes32' },
    { name: 'expectedRevision', type: 'uint256' },
    { name: 'rules', type: 'SourceRule[]' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

void test('PooledRouter CREATE2 vault factory: predictMerchantVault, createMerchantVaultFor, createMerchantVault, owner-only withdraw, and SweepAutomator event compatibility', async (ctx) => {
  const f = await poolFixture(ctx);
  const [base] = f.routes;
  assert(base && f.manifest.coordinator.automator);
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  const owner1 = f.accounts[7]!.account;
  const owner2 = f.accounts[8]!.account;
  const relayer = f.accounts[9]!.account;
  const outsider = f.accounts[6]!.account;

  await assert.rejects(base.router.read.predictMerchantVault([zeroAddress]));
  await assert.rejects(
    base.router.write.createMerchantVaultFor([zeroAddress], {
      account: relayer,
    }),
  );

  const predicted1 = await base.router.read.predictMerchantVault([
    owner1.address,
  ]);
  const m1 = derivedPooledMerchant(f.manifest.deploymentId, owner1.address);
  const createForReceipt = await f.mined(
    base.client,
    await base.router.write.createMerchantVaultFor([owner1.address], {
      account: relayer,
    }),
  );
  const created1 = parseEventLogs({
    abi: base.router.abi,
    eventName: 'MerchantVaultCreated',
    logs: createForReceipt.logs,
  });
  assert.equal(created1.length, 1);
  assert.equal(created1[0]!.args.merchantId, m1.merchantId);
  assert(isAddressEqual(created1[0]!.args.owner, owner1.address));
  assert(isAddressEqual(created1[0]!.args.vault, predicted1));
  assert(
    isAddressEqual(
      await base.router.read.merchantVault([m1.merchantId]),
      predicted1,
    ),
  );

  // Duplicate deployment fails via both entrypoints
  await assert.rejects(
    base.router.write.createMerchantVaultFor([owner1.address], {
      account: relayer,
    }),
  );
  await assert.rejects(
    base.router.write.createMerchantVault({ account: owner1 }),
  );

  // Self-creation via createMerchantVault() also uses CREATE2 and matches prediction
  const predicted2 = await base.router.read.predictMerchantVault([
    owner2.address,
  ]);
  const createSelfReceipt = await f.mined(
    base.client,
    await base.router.write.createMerchantVault({ account: owner2 }),
  );
  const created2 = parseEventLogs({
    abi: base.router.abi,
    eventName: 'MerchantVaultCreated',
    logs: createSelfReceipt.logs,
  })[0]!.args;
  assert(isAddressEqual(created2.vault, predicted2));
  assert(isAddressEqual(created2.owner, owner2.address));

  // Vault custody belongs strictly to owner1, never relayer or outsider
  const vault1 = await base.c.viem.getContractAt('Vault', predicted1);
  assert(isAddressEqual(await vault1.read.owner(), owner1.address));
  await f.mined(
    base.client,
    await base.token.write.mint([predicted1, 50_000n]),
  );
  await assert.rejects(
    vault1.write.withdraw([relayer.address, 10_000n], { account: relayer }),
  );
  await assert.rejects(
    vault1.write.withdraw([outsider.address, 10_000n], { account: outsider }),
  );
  await f.mined(
    base.client,
    await vault1.write.withdraw([owner1.address, 20_000n], { account: owner1 }),
  );
  assert.equal(await base.token.read.balanceOf([owner1.address]), 20_000n);
  assert.equal(await vault1.read.freeBalance(), 30_000n);

  // SweepAutomator accepts MerchantVaultCreated emitted by createMerchantVaultFor
  const log = createForReceipt.logs[0]!;
  await f.confirmed(
    await f.system.write.relay([
      automator.address,
      {
        chainId: BigInt(base.chainId),
        contractAddress: log.address,
        topic0: BigInt(
          toEventSelector('MerchantVaultCreated(bytes32,address,address)'),
        ),
        topic1: BigInt(log.topics[1]!),
        topic2: BigInt(log.topics[2]!),
        topic3: 0n,
        data: log.data,
        blockNumber: log.blockNumber!,
        blockHash: BigInt(log.blockHash!),
        txHash: BigInt(log.transactionHash!),
        logIndex: BigInt(log.logIndex!),
        opCode: 1n,
      },
    ]),
  );
  assert(
    isAddressEqual(
      await automator.read.discoveredOwner([m1.merchantId]),
      owner1.address,
    ),
  );
  assert(
    isAddressEqual(
      await automator.read.discoveredVault([
        m1.merchantId,
        BigInt(base.chainId),
      ]),
      predicted1,
    ),
  );
});

void test('TreasuryMandates.setPolicyBySig: EIP-712 verification, replay/expiry/tamper rejection, revision increment, and SweepAutomator auto-enrollment', async (ctx) => {
  const f = await poolFixture(ctx);
  const [base, uni] = f.routes;
  assert(base && uni && f.manifest.coordinator.automator);
  const mandates = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    f.manifest.coordinator.mandates,
  );
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  await f.confirmed(
    await f.coordinator.write.fundReserve({ value: parseEther('0.05') }),
  );
  await f.confirmed(
    await automator.write.fundReserve({ value: parseEther('0.05') }),
  );

  const owner = f.accounts[7]!;
  const outsider = f.accounts[8]!;
  const relayer = f.accounts[9]!;
  const merchantId = derivedPooledMerchant(
    f.manifest.deploymentId,
    owner.account.address,
  ).merchantId;
  const predictedVault = await base.router.read.predictMerchantVault([
    owner.account.address,
  ]);
  await f.mined(
    base.client,
    await base.router.write.createMerchantVaultFor([owner.account.address], {
      account: relayer.account,
    }),
  );

  // Relay MerchantVaultCreated to SweepAutomator
  const tmp = mkdtempSync(join(tmpdir(), 'mandate-sig-'));
  ctx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const relay = await createLocalRelay(
    parsePooledDeployment(JSON.stringify(f.manifest)),
    new Map([
      [f.manifest.coordinator.chainId, f.cc],
      [base.chainId, base.c],
      [uni.chainId, uni.c],
    ]),
    join(tmp, 'relay.sqlite'),
  );
  try {
    await relay.tick();

    const now = (await f.client.getBlock()).timestamp;
    const deadline = now + 600n;
    const rule = {
      poolId: f.manifest.pool.poolId,
      sourceChainId: BigInt(base.chainId),
      sourceVault: predictedVault,
      destinationChainId: BigInt(uni.chainId),
      destinationRecipient: owner.account.address,
      operatorRecipient: f.manifest.operator as Address,
      accumulationThreshold: 100_000n,
      operatingFloor: 0n,
      grossLot: 100_000n,
      minimumNet: 98_000n,
      maximumFee: 2_000n,
      expiresAt: now + 3600n,
    };
    const domain = {
      name: 'Reactive402 Treasury Mandates',
      version: '2',
      chainId: BigInt(f.manifest.coordinator.chainId),
      verifyingContract: mandates.address,
    } as const;

    const signPolicy = (
      signer: typeof owner,
      expectedRevision: bigint,
      rules: (typeof rule)[],
      sigDeadline: bigint,
    ) =>
      signer.signTypedData({
        domain,
        types: SET_POLICY_TYPES,
        primaryType: 'SetPolicy',
        message: {
          deploymentId: f.manifest.deploymentId,
          merchant: merchantId,
          expectedRevision,
          rules,
          deadline: sigDeadline,
        },
      });

    // Verify contract domainSeparator() and policyDigest() match standard EIP-712
    const expectedDigest = hashTypedData({
      domain,
      types: SET_POLICY_TYPES,
      primaryType: 'SetPolicy',
      message: {
        deploymentId: f.manifest.deploymentId,
        merchant: merchantId,
        expectedRevision: 0n,
        rules: [rule],
        deadline,
      },
    });
    assert.equal(
      await mandates.read.policyDigest([merchantId, 0n, [rule], deadline]),
      expectedDigest,
    );

    const validSig = await signPolicy(owner, 0n, [rule], deadline);

    // 1. Expired deadline
    const expiredSig = await signPolicy(owner, 0n, [rule], now);
    await assert.rejects(
      mandates.write.setPolicyBySig([merchantId, 0n, [rule], now, expiredSig], {
        account: relayer.account,
      }),
    );

    // 2. Wrong expectedRevision
    const wrongRevSig = await signPolicy(owner, 1n, [rule], deadline);
    await assert.rejects(
      mandates.write.setPolicyBySig(
        [merchantId, 1n, [rule], deadline, wrongRevSig],
        { account: relayer.account },
      ),
    );

    // 3. Wrong signer
    const wrongSignerSig = await signPolicy(outsider, 0n, [rule], deadline);
    await assert.rejects(
      mandates.write.setPolicyBySig(
        [merchantId, 0n, [rule], deadline, wrongSignerSig],
        { account: relayer.account },
      ),
    );

    // 4. Tampered field
    await assert.rejects(
      mandates.write.setPolicyBySig(
        [
          merchantId,
          0n,
          [{ ...rule, destinationRecipient: outsider.account.address }],
          deadline,
          validSig,
        ],
        { account: relayer.account },
      ),
    );

    // 5. Valid third-party relayer submission succeeds, increments revision, and triggers SweepAutomator auto-enrollment
    const receipt = await f.confirmed(
      await mandates.write.setPolicyBySig(
        [merchantId, 0n, [rule], deadline, validSig],
        { account: relayer.account },
      ),
    );
    const policyEvents = parseEventLogs({
      abi: mandates.abi,
      eventName: 'PolicyUpdated',
      logs: receipt.logs,
    });
    assert.equal(policyEvents.length, 1);
    assert.equal(policyEvents[0]!.args.merchantId, merchantId);
    assert.equal(policyEvents[0]!.args.revision, 1n);
    assert.equal(await mandates.read.revision([merchantId]), 1n);

    const [configuredRev, storedRule] = await mandates.read.sourceRule([
      merchantId,
      BigInt(base.chainId),
    ]);
    assert.equal(configuredRev, 1n);
    assert.equal(storedRule.grossLot, 100_000n);
    assert(isAddressEqual(storedRule.sourceVault, predictedVault));

    // Drain callbacks -> SweepAutomator auto-enrolls merchant vault
    for (let i = 0; i < 20; i++) {
      const r = await relay.tick();
      assert.equal(r.blocked, 0);
      if (!r.delivered) break;
    }
    assert(
      isAddressEqual(
        await f.coordinator.read.merchantVaults([
          merchantId,
          BigInt(base.chainId),
        ]),
        predictedVault,
      ),
    );
    assert.equal(
      (
        await automator.read.trackers([BigInt(base.chainId), predictedVault])
      )[2],
      true,
    );

    // 6. Replay of rev 0 signature is rejected
    await assert.rejects(
      mandates.write.setPolicyBySig(
        [merchantId, 0n, [rule], deadline, validSig],
        { account: relayer.account },
      ),
    );

    // 7. Subsequent signed update at expectedRevision = 1 succeeds and increments to 2
    const clearSig = await signPolicy(owner, 1n, [], deadline);
    await f.confirmed(
      await mandates.write.setPolicyBySig(
        [merchantId, 1n, [], deadline, clearSig],
        { account: relayer.account },
      ),
    );
    assert.equal(await mandates.read.revision([merchantId]), 2n);
  } finally {
    await relay.close();
  }
});

void test('Bidirectional Unichain -> Base Sweep via SweepAutomator to a smart-contract destinationRecipient (no fallback)', async (ctx) => {
  const f = await poolFixture(ctx);
  const [base, uni] = f.routes;
  assert(base && uni && f.manifest.coordinator.automator);
  const automator = await f.cc.viem.getContractAt(
    'SweepAutomator',
    f.manifest.coordinator.automator,
  );
  const mandates = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    f.manifest.coordinator.mandates,
  );

  const tmp = mkdtempSync(join(tmpdir(), 'uni-to-base-'));
  ctx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const relay = await createLocalRelay(
    parsePooledDeployment(JSON.stringify(f.manifest)),
    new Map([
      [f.manifest.coordinator.chainId, f.cc],
      [base.chainId, base.c],
      [uni.chainId, uni.c],
    ]),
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

    // Deploy minimal smart-contract recipient with no fallback on Base
    const recipientContract = await base.c.viem.deployContract(
      'NoFallbackRecipient',
    );
    const agent = f.accounts[7]!;
    const relayer = f.accounts[9]!.account;
    await assert.rejects(
      relayer.address
        ? base.accounts[9]!.sendTransaction({
            to: recipientContract.address,
            value: 1n,
          })
        : Promise.reject(new Error('missing account')),
    );

    const merchantId = derivedPooledMerchant(
      f.manifest.deploymentId,
      agent.account.address,
    ).merchantId;
    const predictedUniVault = await uni.router.read.predictMerchantVault([
      agent.account.address,
    ]);

    const now = (await f.client.getBlock()).timestamp;
    const deadline = now + 600n;
    const rule = {
      poolId: f.manifest.pool.poolId,
      sourceChainId: BigInt(uni.chainId),
      sourceVault: predictedUniVault,
      destinationChainId: BigInt(base.chainId),
      destinationRecipient: recipientContract.address,
      operatorRecipient: f.manifest.operator as Address,
      accumulationThreshold: 100_000n,
      operatingFloor: 0n,
      grossLot: 100_000n,
      minimumNet: 98_000n,
      maximumFee: 2_000n,
      expiresAt: now + 3600n,
    };
    const sig = await agent.signTypedData({
      domain: {
        name: 'Reactive402 Treasury Mandates',
        version: '2',
        chainId: BigInt(f.manifest.coordinator.chainId),
        verifyingContract: mandates.address,
      },
      types: SET_POLICY_TYPES,
      primaryType: 'SetPolicy',
      message: {
        deploymentId: f.manifest.deploymentId,
        merchant: merchantId,
        expectedRevision: 0n,
        rules: [rule],
        deadline,
      },
    });

    // Submit setPolicyBySig BEFORE deploying the predicted Unichain vault
    await f.confirmed(
      await mandates.write.setPolicyBySig(
        [merchantId, 0n, [rule], deadline, sig],
        { account: relayer },
      ),
    );
    await drain();
    assert.equal(
      await f.coordinator.read.merchantVaults([
        merchantId,
        BigInt(uni.chainId),
      ]),
      zeroAddress,
    );

    // Relayer deploys predicted vault on Unichain -> SweepAutomator auto-enrolls it
    await f.mined(
      uni.client,
      await uni.router.write.createMerchantVaultFor([agent.account.address], {
        account: relayer,
      }),
    );
    await drain();
    assert(
      isAddressEqual(
        await f.coordinator.read.merchantVaults([
          merchantId,
          BigInt(uni.chainId),
        ]),
        predictedUniVault,
      ),
    );
    assert.equal(
      (
        await automator.read.trackers([BigInt(uni.chainId), predictedUniVault])
      )[2],
      true,
    );

    // Incoming USDC on Unichain triggers full Unichain -> Base Sweep to NoFallbackRecipient
    const beforeRecipient = await base.token.read.balanceOf([
      recipientContract.address,
    ]);
    assert.equal(beforeRecipient, 0n);

    await f.mined(
      uni.client,
      await uni.token.write.mint([predictedUniVault, 100_000n]),
    );
    await drain();

    const afterRecipient = await base.token.read.balanceOf([
      recipientContract.address,
    ]);
    assert(
      afterRecipient >= rule.minimumNet && afterRecipient <= rule.grossLot,
      `Expected smart-contract recipient on Base to receive net payout, got ${afterRecipient}`,
    );
    assert.equal(
      await uni.token.read.balanceOf([predictedUniVault]),
      0n,
      'Source Unichain vault must be debited by grossLot',
    );
    assert.equal(
      await f.coordinator.read.activeMatch([f.manifest.pool.poolId]),
      zeroHash,
      'Unichain -> Base match must finalize cleanly',
    );
  } finally {
    await relay.close();
  }
});
