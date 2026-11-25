import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEventLogs, type Hex } from 'viem';
import { poolFixture } from '../test-support/pooled-transport.js';

void test('full exit allocates tied largest remainders and blocks bootstrap while an old claim remains', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.deposit(0, 4, 1n);
  await f.deposit(1, 5, 1n);
  await f.epoch();
  const ids: Hex[] = [];
  for (const i of [4, 5]) {
    const r = await f.confirmed(
      await f.register.write.queueExit([1n, [0n, 0n]], {
        account: f.accounts[i]!.account,
      }),
    );
    ids.push(
      parseEventLogs({
        abi: f.register.abi,
        eventName: 'ExitQueued',
        logs: r.logs,
      })[0]!.args.id,
    );
  }
  const newMoney = await f.deposit(0, 4, 4n);
  await f.epoch();
  assert.equal(await f.register.read.supply(), 0n);
  const winner = BigInt(ids[0]!) < BigInt(ids[1]!) ? ids[0]! : ids[1]!;
  assert.deepEqual((await f.register.read.exitRecord([winner])).claims, [
    1n,
    1n,
  ]);
  assert.equal(await b.vault.read.depositState([newMoney]), 1);
  await b.vault.write.claimExit([winner]);
  await f.epoch();
  assert.equal(await f.register.read.supply(), 0n);
  await u.vault.write.claimExit([winner]);
  await f.epoch();
  assert.equal(await f.register.read.supply(), 4n);
});

void test('sealed deposits, cap order, external cash and replayed barrier receipts', async (ctx) => {
  const f = await poolFixture(ctx);
  const [b, u] = f.routes;
  assert(b && u);
  await f.register.write.configureLimits([[30n, 30n], [10n, 10n], 12n]);
  const nonscarce = await f.deposit(0, 4, 12n),
    scarce = await f.deposit(1, 4, 9n);
  const tooSmall = await f.deposit(0, 5, 5n, 30n);
  const extra = await f.mined(
    b.client,
    await b.token.write.mint([b.poolVault, 300n]),
  );
  await f.observe(b, extra);
  const reqs = f.requests(
    await f.confirmed(await f.register.write.closeEpoch()),
  );
  const sealed = await f.deliver(reqs[0]!);
  await assert.rejects(
    b.vault.write.returnDeposit([nonscarce], {
      account: b.accounts[4]!.account,
    }),
  );
  const late = await f.deposit(0, 5, 8n);
  await f.observe(b, sealed);
  await f.observe(b, sealed);
  await assert.rejects(f.register.write.priceEpoch());
  const uniseal = await f.deliver(reqs[1]!);
  await f.observe(u, uniseal);
  await f.register.write.setImpaired([true]);
  await assert.rejects(f.register.write.priceEpoch());
  await f.register.write.setImpaired([false]);
  const apply = f.requests(
    await f.confirmed(await f.register.write.priceEpoch()),
  );
  const first = await f.deliver(apply[0]!);
  await f.observe(b, first);
  await f.observe(b, first);
  assert.equal(await f.register.read.phase(), 2);
  await f.observe(u, await f.deliver(apply[1]!));
  assert.equal(await f.register.read.supply(), 9n);
  assert.equal(await u.vault.read.depositState([scarce]), 3);
  assert.equal(await b.vault.read.unsolicitedCash(), 300n);
  assert.equal(await b.vault.read.freeBalance(), 0n);
  for (const [id, owner] of [
    [nonscarce, 4],
    [tooSmall, 5],
    [late, 5],
  ] as const)
    await b.vault.write.returnDeposit([id], {
      account: b.accounts[owner]!.account,
    });
  assert.equal(await b.vault.read.pendingDeposits(), 0n);
  assert.equal(await b.vault.read.cash(), 300n);
  const next = f.requests(
    await f.confirmed(await f.register.write.closeEpoch()),
  );
  await f.observe(u, uniseal);
  await f.observe(b, sealed);
  await assert.rejects(f.register.write.priceEpoch());
  for (const q of next) await f.observe(q.route, await f.deliver(q));
  await f.flow(await f.register.write.priceEpoch());
});

void test('only current-generation authenticated snapshots cover uncertainty', async (ctx) => {
  const f = await poolFixture(ctx);
  const b = f.routes[0]!;
  const scope = [BigInt(b.chainId), b.poolVault] as const;
  const q1 = f.requests(
    await f.confirmed(await f.coordinator.write.reconcile(scope)),
  )[0]!;
  const old = await f.deliver(q1);
  const q2 = f.requests(
    await f.confirmed(await f.coordinator.write.reconcile(scope)),
  )[0]!;
  await f.observe(b, old);
  assert.equal((await f.coordinator.read.observation(scope))[0], false);
  const fresh = await f.deliver(q2);
  const recordLog = fresh.logs.find(
    (l) => l.address.toLowerCase() === b.router.address.toLowerCase(),
  )!;
  const record = {
    chainId: BigInt(b.chainId),
    contractAddress: recordLog.address,
    topic0: BigInt(recordLog.topics[0]!),
    topic1: 0n,
    topic2: 0n,
    topic3: 0n,
    data: recordLog.data,
    blockNumber: fresh.blockNumber,
    blockHash: BigInt(fresh.blockHash),
    txHash: BigInt(fresh.transactionHash),
    logIndex: BigInt(recordLog.logIndex),
    opCode: 1n,
  };
  await assert.rejects(f.coordinator.write.react([record]));
  await f.system.write.relay([
    f.coordinator.address,
    { ...record, contractAddress: b.token.address },
  ]);
  assert.equal((await f.coordinator.read.observation(scope))[0], false);
  await f.observe(b, fresh);
  await f.observe(b, old);
  const view = await f.coordinator.read.observation(scope);
  assert.equal(view[0], true);
  assert.equal(view[3], 3n);
});

void test('a deposit backlog seals bounded batches without letting unpriceable requests block later LPs', async (ctx) => {
  const f = await poolFixture(ctx);
  const b = f.routes[0]!;
  const lp = b.accounts[7]!.account;
  assert(!f.manifest.providers.includes(lp.address));
  for (let i = 0; i < 5; ++i) await f.deposit(0, 4, 1n, 2n);
  const next = await f.deposit(0, 7, 20n);
  const canceled = await f.deposit(0, 7, 12n);
  await b.vault.write.returnDeposit([canceled], { account: lp });
  await assert.rejects(
    b.vault.write.returnDeposit([canceled], { account: lp }),
  );
  const requests = f.requests(
    await f.confirmed(await f.register.write.closeEpoch()),
  );
  for (const q of requests) {
    const receipt = await f.deliver(q);
    assert(receipt.gasUsed < q.gas);
    // A maximum-size barrier fits inside the live 900k gas limit including
    // the system call frame and transaction overhead, with room to spare.
    await f.observe(q.route, receipt, 750_000n);
  }
  await f.flow(await f.register.write.priceEpoch());
  assert.equal(await b.vault.read.freeBalance(), 0n);
  assert.equal(await b.vault.read.depositState([next]), 1);
  assert.equal(await b.vault.read.pendingDeposits(), 25n);
  await f.epoch();
  assert.equal(await b.vault.read.freeBalance(), 20n);
  assert.equal(await f.register.read.shares([lp.address]), 20n);
  assert.equal(await b.vault.read.pendingDeposits(), 5n);
});
