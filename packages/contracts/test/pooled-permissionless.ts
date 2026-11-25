import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  encodeFunctionData,
  encodeAbiParameters,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
} from 'viem';
import {
  pooledMatchId,
  standingAuthorizationDigest,
  type PooledMatchTerms,
} from '@reactive402/shared/pooled';
import { poolFixture } from '../test-support/pooled-transport.js';

void test('wallet-created vaults accept funds before opt-in and only current, funded, authenticated mandates can Sweep', async (ctx) => {
  const f = await poolFixture(ctx);
  const [source, destination] = f.routes;
  assert(source && destination);
  const wallet = f.accounts[7]!.account;
  const lp = f.accounts[8]!.account;
  const outsider = f.accounts[9]!.account;
  assert(
    !f.manifest.merchants.some(({ owner }) =>
      isAddressEqual(owner, wallet.address),
    ),
  );
  assert(
    !f.manifest.providers.some((provider) =>
      isAddressEqual(provider, lp.address),
    ),
  );
  const { deploymentId, pool } = f.manifest;
  function id(owner: Address) {
    return keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'address' }],
        [deploymentId, owner],
      ),
    );
  }
  const merchantId = id(wallet.address);
  const sourceChainId = BigInt(source.chainId);
  const destinationChainId = BigInt(destination.chainId);
  const creation = await f.mined(
    source.client,
    await source.router.write.createMerchantVault({ account: wallet }),
  );
  const created = parseEventLogs({
    abi: source.router.abi,
    eventName: 'MerchantVaultCreated',
    logs: creation.logs,
  })[0]!.args;
  assert(isAddressEqual(created.owner, wallet.address));
  assert.equal(created.merchantId, merchantId);
  assert.equal(creation.logs.length, 1);
  const sourceVault = created.vault;
  assert.equal(
    await source.router.read.merchantVault([merchantId]),
    sourceVault,
  );
  assert.equal(
    await source.router.read.vaultParticipant([sourceVault]),
    merchantId,
  );
  assert.equal(
    await source.router.read.canonicalMerchant([sourceVault]),
    merchantId,
  );
  await assert.rejects(
    source.router.write.createMerchantVault({ account: wallet }),
  );
  await assert.rejects(
    source.router.write.snapshot([f.coordinator.address, sourceVault, 1n]),
  );
  await assert.rejects(
    source.proxy.write.deliver(
      [
        source.router.address,
        encodeFunctionData({
          abi: source.router.abi,
          functionName: 'snapshot',
          args: [f.coordinator.address, sourceVault, 1n],
        }),
      ],
      { account: wallet },
    ),
  );

  const vault = await source.c.viem.getContractAt('Vault', sourceVault);
  assert(isAddressEqual(await vault.read.owner(), wallet.address));
  assert(isAddressEqual(await vault.read.token(), source.token.address));
  assert(isAddressEqual(await vault.read.router(), source.router.address));
  await f.mined(
    source.client,
    await source.token.write.mint([sourceVault, 2_000_001n]),
  );
  const withdrawal = await f.mined(
    source.client,
    await vault.write.withdraw([wallet.address, 1n], { account: wallet }),
  );
  assert.equal(withdrawal.logs.length, 1);
  assert.equal(await vault.read.freeBalance(), 2_000_000n);

  await f.deposit(1, 8, 3_000_000n);
  await f.epoch();
  assert.equal(await f.register.read.shares([lp.address]), 3_000_000n);
  const mandate = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    await f.coordinator.read.mandates(),
  );
  const after = (await f.client.getBlock()).timestamp;
  const rule = {
    poolId: pool.poolId,
    sourceChainId,
    sourceVault,
    destinationChainId,
    destinationRecipient: wallet.address,
    operatorRecipient: f.manifest.operator,
    accumulationThreshold: 1_000_000n,
    operatingFloor: 0n,
    grossLot: 1_000_000n,
    minimumNet: 999_000n,
    maximumFee: 1_000n,
    expiresAt: after + 1_000n,
  };
  const enrollment = [wallet.address, sourceChainId, sourceVault] as const;
  await assert.rejects(f.coordinator.write.enrollMerchant(enrollment));
  await assert.rejects(
    mandate.write.setPolicy([merchantId, 0n, [rule]], { account: outsider }),
  );
  await mandate.write.setPolicy([merchantId, 0n, [rule]], { account: wallet });
  await assert.rejects(f.coordinator.write.enrollMerchant(enrollment));
  assert.equal(
    await f.coordinator.read.merchantVaults([merchantId, sourceChainId]),
    zeroAddress,
  );
  await f.confirmed(
    await f.coordinator.write.fundReserve({ value: 10n ** 18n }),
  );
  await assert.rejects(
    f.coordinator.write.enrollMerchant(enrollment, { account: wallet }),
  );

  const forgedVault = await source.c.viem.deployContract('Vault', [
    outsider.address,
    source.router.address,
    source.token.address,
  ]);
  const forgedId = id(outsider.address);
  await mandate.write.setPolicy(
    [forgedId, 0n, [{ ...rule, sourceVault: forgedVault.address }]],
    { account: outsider },
  );
  const forgery = await f.confirmed(
    await f.coordinator.write.enrollMerchant([
      outsider.address,
      sourceChainId,
      forgedVault.address,
    ]),
  );
  await assert.rejects(f.deliver(f.requests(forgery)[0]!));
  assert.equal(
    (
      await f.coordinator.read.observation([sourceChainId, forgedVault.address])
    )[0],
    false,
  );

  const subscriptions = await f.system.read.subscriptions();
  const receipt = await f.confirmed(
    await f.coordinator.write.enrollMerchant(enrollment),
  );
  assert.equal(await f.system.read.subscriptions(), subscriptions);
  await assert.rejects(f.coordinator.write.enrollMerchant(enrollment));
  const observation = [sourceChainId, sourceVault] as const;
  const priorSnapshot = await f.deliver(f.requests(receipt)[0]!);
  const currentSnapshot = f.requests(
    await f.confirmed(await f.coordinator.write.reconcile(observation)),
  )[0]!;
  await f.observe(source, priorSnapshot);
  assert.equal((await f.coordinator.read.observation(observation))[0], false);
  await f.observe(source, await f.deliver(currentSnapshot));
  assert.equal((await f.coordinator.read.observation(observation))[0], true);
  const testClient = await f.cc.viem.getTestClient();
  await testClient.setNextBlockTimestamp({
    timestamp: (await f.client.getBlock()).timestamp + 121n,
  });
  await testClient.mine({ blocks: 1 });
  assert.equal((await f.coordinator.read.observation(observation))[0], false);

  const terms: PooledMatchTerms = {
    deploymentId,
    coordinatorChainId: BigInt(f.manifest.coordinator.chainId),
    coordinator: f.coordinator.address,
    poolId: pool.poolId,
    merchantId,
    participantId: merchantId,
    authorizationKind: 1,
    authorizationDigest: zeroHash,
    intentNonce: 1n,
    policyRevision: 1n,
    sourceChainId,
    sourceRouter: source.router.address,
    sourceToken: source.token.address,
    sourceVault,
    sourcePoolVault: source.poolVault,
    sourceOperatingFloor: rule.operatingFloor,
    destinationChainId,
    destinationRouter: destination.router.address,
    destinationToken: destination.token.address,
    destinationPoolVault: destination.poolVault,
    destinationRecipient: wallet.address,
    operatorRecipient: rule.operatorRecipient as Address,
    grossDebit: rule.grossLot,
    netCredit: rule.minimumNet,
    operatorFee: 500n,
    poolFee: 500n,
    quoteExpiresAt: after + 700n,
    prepareDeadline: after + 800n,
  };
  terms.authorizationDigest = standingAuthorizationDigest(terms);
  const limits = {
    grossDebitCap: terms.grossDebit,
    minimumNetPayout: terms.netCredit,
    maximumTotalFee: rule.maximumFee,
    expiresAt: rule.expiresAt,
  };
  const open = [terms, limits, '0x'] as const;
  const forgedTerms = {
    ...terms,
    merchantId: forgedId,
    participantId: forgedId,
    sourceVault: forgedVault.address,
  };
  forgedTerms.authorizationDigest = standingAuthorizationDigest(forgedTerms);
  await assert.rejects(
    f.coordinator.write.openIntent([forgedTerms, limits, '0x']),
  );
  await assert.rejects(f.coordinator.write.openIntent(open));
  await f.flow(await f.coordinator.write.reconcile(observation));
  await assert.rejects(
    f.coordinator.write.openIntent(open, { account: wallet }),
  );
  const match = pooledMatchId(terms);
  const prepare = f.requests(
    await f.confirmed(await f.coordinator.write.openIntent(open)),
  );
  await f.observe(source, await f.deliver(prepare[0]!));
  const commit = await f.observe(destination, await f.deliver(prepare[1]!));
  await mandate.write.setPolicy([merchantId, 1n, []], { account: wallet });
  await f.mined(
    destination.client,
    await destination.proxy.write.setDebt([destination.router.address, 1n]),
  );
  await assert.rejects(f.deliver(commit[1]!));
  assert.equal((await f.coordinator.read.matchStatus([match]))[0], 1);
  assert.equal(await destination.vault.read.payoutReserved(), terms.netCredit);

  const sourcePayment = await f.deliver(commit[0]!);
  await f.observe(source, sourcePayment);
  await f.mined(
    destination.client,
    await destination.router.write.fundReserve({ value: 1n }),
  );
  const destinationPayment = await f.deliver(commit[1]!);
  const allocation = await f.observe(destination, destinationPayment);
  for (const q of allocation) await f.observe(q.route, await f.deliver(q));
  for (const [route, payment] of [
    [source, sourcePayment],
    [destination, destinationPayment],
  ] as const) {
    const leg = parseEventLogs({
      abi: route.router.abi,
      eventName: 'Evidence',
      logs: payment.logs,
    }).find((log) => log.args.kind === 1);
    assert.equal(leg?.args.subject, match);
  }
  assert.deepEqual(await f.coordinator.read.matchStatus([match]), [
    1,
    5,
    5,
    true,
    true,
  ]);
  assert.equal(
    await source.token.read.balanceOf([sourceVault]),
    2_000_000n - terms.grossDebit,
  );
  assert.equal(
    await destination.token.read.balanceOf([wallet.address]),
    terms.netCredit,
  );
});
