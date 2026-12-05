import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashTypedData, parseEventLogs, zeroHash } from 'viem';
import {
  pooledMatchId,
  standingAuthorizationDigest,
  treasuryIntentTypedData,
  type PooledMatchTerms,
} from '@reactive402/shared/pooled';
import { poolFixture } from '../test-support/pooled-transport.js';

type Fixture = Awaited<ReturnType<typeof poolFixture>>;
async function quote(
  f: Fixture,
  i: number,
  nonce: bigint,
  gross: bigint,
  net: bigint,
  op: bigint,
  merchantIndex = i,
) {
  const m = f.manifest.merchants[merchantIndex]!,
    src = f.routes[i]!,
    dst = f.routes[1 - i]!;
  const now = (await f.client.getBlock()).timestamp;
  const t: PooledMatchTerms = {
    deploymentId: f.manifest.deploymentId,
    coordinatorChainId: 31339n,
    coordinator: f.coordinator.address,
    poolId: f.manifest.pool.poolId,
    merchantId: m.merchantId,
    participantId: m.participantId,
    authorizationKind: 0,
    authorizationDigest: zeroHash,
    intentNonce: nonce,
    policyRevision: 0n,
    sourceChainId: BigInt(src.chainId),
    sourceRouter: src.router.address,
    sourceToken: src.token.address,
    sourceVault: src.merchantVaults[merchantIndex]!.vault,
    sourcePoolVault: src.poolVault,
    sourceOperatingFloor: 0n,
    destinationChainId: BigInt(dst.chainId),
    destinationRouter: dst.router.address,
    destinationToken: dst.token.address,
    destinationPoolVault: dst.poolVault,
    destinationRecipient: m.owner,
    operatorRecipient: f.manifest.operator,
    grossDebit: gross,
    netCredit: net,
    operatorFee: op,
    poolFee: gross - net - op,
    quoteExpiresAt: now + 1000n,
    prepareDeadline: now + 4000n,
  };
  const limits = {
    grossDebitCap: gross,
    minimumNetPayout: net,
    maximumTotalFee: gross - net,
    expiresAt: now + 8000n,
  };
  const typed = treasuryIntentTypedData(t, limits);
  const signature = await src.accounts[merchantIndex + 1]!.signTypedData(typed);
  t.authorizationDigest = hashTypedData(typed);
  return {
    t,
    id: pooledMatchId(t),
    open: () => f.coordinator.write.openIntent([t, limits, signature]),
    limits,
    signature,
  };
}
void test('authenticated golden fills, immutable unpaid entitlements, missing receipts and independent basket claims', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(0, 4, 100000000n);
  await f.deposit(1, 4, 100000000n);
  await f.epoch();
  assert.equal(await f.register.read.supply(), 200000000n);
  const a = await quote(f, 0, 1n, 50000000n, 49880000n, 30000n);
  const reverse = await quote(f, 1, 1n, 25000000n, 24940000n, 15000n);
  for (const [chain, q] of [
    [b, a],
    [u, reverse],
  ] as const)
    await f.observe(
      chain,
      await f.mined(
        chain.client,
        await chain.token.write.mint([q.t.sourceVault, q.t.grossDebit]),
      ),
    );
  await assert.rejects(
    f.coordinator.write.openIntent([
      { ...a.t, operatorRecipient: f.accounts[3]!.account.address },
      a.limits,
      a.signature,
    ]),
  );
  const opened = await f.confirmed(await a.open());
  assert.equal(
    parseEventLogs({
      abi: f.coordinator.abi,
      eventName: 'MatchOpened',
      logs: opened.logs,
    })[0]!.args.matchId,
    a.id,
  );
  const prep = f.requests(opened);
  assert.equal(prep.length, 2);
  await assert.rejects(b.router.write.prepare([f.coordinator.address, a.t]));
  await assert.rejects(
    b.proxy.write.deliver([b.router.address, prep[0]!.payload]),
  );
  await assert.rejects(reverse.open());
  const sourcePrepared = await f.deliver(prep[0]!);
  await f.observe(b, sourcePrepared);
  await f.observe(b, sourcePrepared);
  const payer = await b.c.viem.getContractAt('Vault', a.t.sourceVault);
  await assert.rejects(
    payer.write.withdraw([a.t.destinationRecipient, 1n], {
      account: b.accounts[1]!.account,
    }),
  );
  const decisions = await f.observe(u, await f.deliver(prep[1]!));
  assert.equal(decisions.length, 2);
  await f.observe(u, await f.deliver(decisions[1]!));
  const sourcePaid = await f.deliver(decisions[0]!);
  // Withhold the source receipt. Status reads the fixed entitlement and cannot pay again.
  await f.flow(await f.coordinator.write.requestStatus([a.id]));
  await f.observe(b, sourcePaid);
  assert.deepEqual(await f.coordinator.read.matchStatus([a.id]), [
    1,
    5,
    5,
    true,
    true,
  ]);
  await assert.rejects(a.open());
  await f.mined(b.client, await b.vault.write.collectFee([a.id]));
  await f.deposit(1, 5, 100045000n);
  await f.epoch();
  assert.equal(
    await f.register.read.shares([f.accounts[5]!.account.address]),
    100000000n,
  );
  const revOpen = await f.confirmed(await reverse.open());
  const req = f.requests(revOpen);
  await f.observe(b, await f.deliver(req[1]!));
  const commit = await f.observe(u, await f.deliver(req[0]!));
  await f.observe(u, await f.deliver(commit[0]!));
  await f.mined(b.client, await b.proxy.write.setDebt([b.router.address, 1n]));
  await assert.rejects(f.deliver(commit[1]!));
  assert.equal(await b.vault.read.freeBalance(), 125030000n);
  assert.equal(await u.vault.read.provisionalSource(), 25000000n);
  assert.equal(await u.vault.read.cash(), 175165000n);
  const exitR = await f.confirmed(
    await f.register.write.queueExit([100000000n, [0n, 0n]], {
      account: f.accounts[5]!.account,
    }),
  );
  const exit = parseEventLogs({
    abi: f.register.abi,
    eventName: 'ExitQueued',
    logs: exitR.logs,
  })[0]!.args.id;
  await f.flow(await f.register.write.closeEpoch());
  await assert.rejects(f.register.write.priceEpoch());
  await f.coordinator.write.setPaused([reverse.t.poolId, true]);
  await assert.rejects(f.coordinator.write.expire([reverse.id]));
  await f.mined(b.client, await b.router.write.fundReserve({ value: 1n }));
  await f.mined(b.client, await b.token.write.setBlockedSender([b.poolVault]));
  await f.flow(await f.coordinator.write.redeliver([reverse.id]));
  assert.equal((await b.router.read.legs([reverse.id]))[3], 4);
  await assert.rejects(
    b.router.write.claim([reverse.id], { account: b.accounts[3]!.account }),
  );
  await f.mined(
    b.client,
    await b.token.write.setBlockedSender([
      '0x0000000000000000000000000000000000000000',
    ]),
  );
  const paid = await f.mined(
    b.client,
    await b.router.write.claim([reverse.id], {
      account: b.accounts[2]!.account,
    }),
  );
  const allocate = await f.observe(b, paid);
  assert.equal(allocate.length, 1);
  assert.equal((await f.observe(b, paid)).length, 0);
  const alloc = await f.deliver(allocate[0]!);
  await f.observe(u, alloc);
  await f.observe(u, alloc);
  assert.deepEqual(await f.coordinator.read.matchStatus([reverse.id]), [
    1,
    5,
    5,
    true,
    true,
  ]);
  await f.deliver(commit[1]!);
  await assert.rejects(b.router.write.claim([reverse.id]));
  await f.mined(u.client, await u.vault.write.collectFee([reverse.id]));
  await assert.rejects(u.vault.write.collectFee([reverse.id]));
  await f.flow(await f.register.write.retryEpoch());
  await f.flow(await f.register.write.priceEpoch());
  assert.deepEqual((await f.register.read.exitRecord([exit])).claims, [
    41676666n,
    58383333n,
  ]);
  await assert.rejects(
    b.vault.write.claimExit([exit], { account: b.accounts[3]!.account }),
  );
  await f.mined(b.client, await b.vault.write.claimExit([exit]));
  assert.equal(await u.vault.read.exitClaims(), 58383333n);
  await f.mined(u.client, await u.vault.write.claimExit([exit]));
  for (const [idx, x] of f.routes.entries()) {
    const closing =
      idx === 0
        ? [83353334n, 24940000n, 30000n, 41676666n]
        : [116766667n, 49880000n, 15000n, 58383333n];
    for (const [j, addr] of [
      x.poolVault,
      f.manifest.merchants[1 - idx]!.owner,
      f.manifest.operator,
      f.accounts[5]!.account.address,
    ].entries()) {
      assert.equal(await x.token.read.balanceOf([addr]), closing[j]);
    }
    assert.equal(
      await x.token.read.totalSupply(),
      closing.reduce((sum, n) => sum + n, 0n),
    );
  }
});

void test('standing policy checks revision, owner, beneficiaries, nonce and actual source threshold', async (ctx) => {
  const f = await poolFixture(ctx);
  await f.coordinator.write.setAutomator([
    '0x0000000000000000000000000000000000000000',
  ]);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(1, 4, 3000000n);
  await f.epoch();
  const q = await quote(f, 0, 7n, 1000000n, 999000n, 500n);
  const { t } = q;
  const policy = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    await f.coordinator.read.mandates(),
  );
  const rule = {
    poolId: t.poolId,
    sourceChainId: t.sourceChainId,
    sourceVault: t.sourceVault,
    destinationChainId: t.destinationChainId,
    destinationRecipient: t.destinationRecipient,
    operatorRecipient: t.operatorRecipient,
    accumulationThreshold: 1500000n,
    operatingFloor: 200000n,
    grossLot: t.grossDebit,
    minimumNet: t.netCredit,
    maximumFee: 1000n,
    expiresAt: q.limits.expiresAt,
  };
  const asMerchant = { account: f.accounts[1]!.account };
  await assert.rejects(policy.write.setPolicy([t.merchantId, 0n, [rule]]));
  await policy.write.setPolicy([t.merchantId, 0n, [rule]], asMerchant);
  const terms = {
    ...t,
    authorizationKind: 1,
    policyRevision: 1n,
    sourceOperatingFloor: rule.operatingFloor,
  };
  function authorize(newTerms: PooledMatchTerms) {
    return {
      ...newTerms,
      authorizationDigest: standingAuthorizationDigest(newTerms),
    };
  }
  const bound = authorize(terms);
  const open = (v: PooledMatchTerms) =>
    f.coordinator.write.openIntent([v, q.limits, '0x']);
  await assert.rejects(open(bound));
  await f.observe(
    b,
    await f.mined(
      b.client,
      await b.token.write.mint([t.sourceVault, 1500000n]),
    ),
  );
  await assert.rejects(
    open(
      authorize({
        ...terms,
        destinationRecipient: f.accounts[3]!.account.address,
      }),
    ),
  );
  await assert.rejects(
    open(
      authorize({
        ...terms,
        netCredit: t.netCredit - 1n,
        poolFee: t.poolFee + 1n,
      }),
    ),
  );
  const first = f.requests(await f.confirmed(await open(bound)));
  const vault = await b.c.viem.getContractAt('Vault', t.sourceVault);
  const withdrew = await f.mined(
    b.client,
    await vault.write.withdraw([asMerchant.account.address, 1n], {
      account: b.accounts[1]!.account,
    }),
  );
  const cancel = await f.observe(b, await f.deliver(first[0]!));
  assert.equal(cancel.length, 2);
  await f.observe(u, await f.deliver(cancel[1]!)); // Cancel reached this router before prepare.
  const latePrepare = await f.deliver(first[1]!);
  await f.observe(u, latePrepare);
  await f.observe(b, await f.deliver(cancel[0]!));
  const id = pooledMatchId(bound);
  assert.deepEqual(await f.coordinator.read.matchStatus([id]), [
    2,
    3,
    3,
    false,
    true,
  ]);
  assert.equal(await u.vault.read.payoutReserved(), 0n);
  await assert.rejects(open(bound));
  await f.observe(b, withdrew);
  await f.observe(
    b,
    await f.mined(b.client, await b.token.write.mint([t.sourceVault, 1n])),
  );
  const fresh = authorize({ ...terms, intentNonce: 8n });
  const next = f.requests(await f.confirmed(await open(fresh)));
  await f.observe(b, await f.deliver(next[0]!));
  const committed = await f.observe(u, await f.deliver(next[1]!));
  await policy.write.setPolicy([t.merchantId, 1n, []], asMerchant);
  for (const r of committed) {
    const follow = await f.observe(r.route, await f.deliver(r));
    for (const a of follow) await f.observe(a.route, await f.deliver(a));
  }
  assert.deepEqual(
    await f.coordinator.read.matchStatus([pooledMatchId(fresh)]),
    [1, 5, 5, true, true],
  );
  await assert.rejects(open(authorize({ ...terms, intentNonce: 9n })));
});

void test('corrective fills require independently funded custody and improve both chain targets', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(0, 4, 80000000n);
  await f.deposit(1, 4, 120000000n);
  await f.epoch();
  const q = await quote(f, 0, 1n, 10000000n, 9900000n, 20000n);
  const participant = f.manifest.correctiveParticipant;
  async function signed(t: PooledMatchTerms) {
    const typed = treasuryIntentTypedData(t, q.limits);
    const exact = { ...t, authorizationDigest: hashTypedData(typed) };
    const sig = await f.routes[0]!.accounts[4]!.signTypedData(typed);
    return () => f.coordinator.write.openIntent([exact, q.limits, sig]);
  }
  const t = {
    ...q.t,
    authorizationKind: 2,
    merchantId: zeroHash,
    participantId: participant.participantId,
    sourceVault: b.correctiveVault,
    destinationRecipient: participant.owner,
  };
  await f.observe(
    b,
    await f.mined(
      b.client,
      await b.token.write.mint([b.correctiveVault, 20000000n]),
    ),
  );
  await assert.rejects(
    (await signed({ ...t, sourceVault: q.t.sourceVault }))(),
  );
  const open = await signed(t);
  await f.flow(await open());
  assert.equal(await b.vault.read.freeBalance(), 89980000n);
  assert.equal(await u.vault.read.freeBalance(), 110100000n);
  assert.equal(await b.token.read.balanceOf([b.correctiveVault]), 10000000n);
  assert.equal(await u.token.read.balanceOf([participant.owner]), 9900000n);
  assert.equal(await f.register.read.supply(), 200000000n);
  const next = await signed({ ...t, intentNonce: 2n });
  await f.mined(
    b.client,
    await b.router.write.setCorrectiveTarget([t.poolId, 85000000n]),
  );
  await f.flow(await next());
  assert.equal(await b.token.read.balanceOf([b.correctiveVault]), 10000000n);
});

void test('a late second prepare cancels at the exact coordinator deadline and releases only the reservation', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(1, 4, 2000000n);
  await f.epoch();
  const a = await quote(f, 0, 1n, 1000000n, 1000000n, 0n);
  await f.observe(
    b,
    await f.mined(
      b.client,
      await b.token.write.mint([a.t.sourceVault, 1000001n]),
    ),
  );
  const req = f.requests(await f.confirmed(await a.open()));
  await f.observe(b, await f.deliver(req[0]!));
  const dst = await f.deliver(req[1]!);
  const payer = await b.c.viem.getContractAt('Vault', a.t.sourceVault);
  const owner = b.accounts[1]!.account;
  assert.equal(await payer.read.freeBalance(), 1n);
  await f.observe(
    b,
    await f.mined(
      b.client,
      await payer.write.withdraw([owner.address, 1n], { account: owner }),
    ),
  );
  await assert.rejects(
    payer.write.withdraw([owner.address, 1n], { account: owner }),
  );
  await (
    await f.cc.viem.getTestClient()
  ).setNextBlockTimestamp({ timestamp: a.t.prepareDeadline });
  const cancels = await f.observe(u, dst);
  assert.equal(cancels.length, 2);
  for (const q of cancels) await f.observe(q.route, await f.deliver(q));
  assert.deepEqual(await f.coordinator.read.matchStatus([a.id]), [
    2,
    3,
    3,
    false,
    true,
  ]);
  assert.equal(await payer.read.freeBalance(), 1000000n);
  assert.equal(await u.vault.read.freeBalance(), 2000000n);
  assert.equal(await u.token.read.balanceOf([a.t.destinationRecipient]), 0n);
});

void test('two funded merchants contend for the final payout unit above the destination floor', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(1, 4, 1000001n);
  await f.epoch();
  const first = await quote(f, 0, 1n, 1n, 1n, 0n, 0),
    second = await quote(f, 0, 1n, 1n, 1n, 0n, 1);
  for (const q of [first, second])
    await f.observe(
      b,
      await f.mined(b.client, await b.token.write.mint([q.t.sourceVault, 1n])),
    );
  const open = await first.open();
  await assert.rejects(second.open());
  await f.flow(open);
  await f.flow(await second.open());
  assert.deepEqual(await f.coordinator.read.matchStatus([first.id]), [
    1,
    5,
    5,
    true,
    true,
  ]);
  assert.deepEqual(await f.coordinator.read.matchStatus([second.id]), [
    2,
    3,
    3,
    false,
    true,
  ]);
  assert.equal(await b.token.read.balanceOf([second.t.sourceVault]), 1n);
  assert.equal(
    await u.token.read.balanceOf([first.t.destinationRecipient]),
    1n,
  );
  assert.equal(
    await u.token.read.balanceOf([second.t.destinationRecipient]),
    0n,
  );
  assert.equal(await u.vault.read.freeBalance(), 1000000n);
});
