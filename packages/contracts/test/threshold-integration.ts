import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zeroAddress, type Hex } from 'viem';
import { LegState } from '@reactive402/shared';
import {
  createThresholdFixture,
  lot,
  mined,
  net,
  tokenTransfers,
} from '../test-support/threshold-fixture.js';

type Fixture = Awaited<ReturnType<typeof createThresholdFixture>>;
type Requests = ReturnType<Fixture['callbackRequests']>;
const timeout = { timeout: 45_000 };
const known = (value: bigint) => ({ kind: 'known', value });

async function settleMatch(f: Fixture, prepares: Requests) {
  const match = await f.current();
  const [sourceCommit, preferredCommit] = await f.prepare(prepares, match);
  const source = await f.pay(sourceCommit, match.id);
  assert.equal(source.next.length, 0, 'preferred leg still outstanding');
  const preferred = await f.pay(preferredCommit, match.id);
  return { match, source, preferred, next: preferred.next };
}

async function assertSettled(
  f: Fixture,
  paid: { id: Hex; sourceChainId: number }[],
) {
  const final = await f.adapter.read();
  assert.equal(final.current, null);
  assert.equal(final.history.length, paid.length);
  assert.equal(new Set(paid.map(({ id }) => id)).size, paid.length);
  for (const { id, sourceChainId } of paid) {
    assert.partialDeepStrictEqual(
      final.history.find((match) => match.id === id),
      {
        state: 'COMPLETED',
        decision: 'COMMIT',
        source: 'PAID',
        destination: 'PAID',
        terms: {
          sourceChainId: BigInt(sourceChainId),
          destinationChainId: BigInt(f.preferred.chainId),
          gross: lot,
          net,
        },
      },
    );
  }
  for (const route of f.routes) {
    const merchant = known(
      route === f.preferred ? BigInt(paid.length) * net : 0n,
    );
    const maker = known(
      BigInt(
        paid.filter(({ sourceChainId }) => sourceChainId === route.chainId)
          .length,
      ) * lot,
    );
    assert.partialDeepStrictEqual(
      final.balances.find(({ chainId }) => chainId === route.chainId),
      {
        merchant,
        maker,
        observedMerchant: merchant,
        observedMaker: maker,
        merchantReserved: 0n,
        makerReserved: 0n,
        actualMerchantReserved: known(0n),
        actualMakerReserved: known(0n),
      },
    );
  }
}

async function assertReportOnly(
  f: Fixture,
  delivery: Awaited<ReturnType<Fixture['deliver']>>,
) {
  assert.equal(
    tokenTransfers(delivery).length,
    0,
    'a paid leg cannot transfer twice',
  );
  const reports = await f.observe(delivery);
  assert.equal(reports.length, 1, 'callback publishes a fresh report');
  return f.callbackRequests(...reports);
}

void test(
  'signed x402 purchase crosses the local threshold and pays both Sweep legs',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release));
    const { purchase, prepares } = await f.buyThreshold({ checkQuote: true });
    const { match, source, preferred, next } = await settleMatch(f, prepares);
    assert.equal(next.length, 0);
    await assertSettled(f, [{ id: match.id, sourceChainId: f.source.chainId }]);
    t.diagnostic(
      `local purchase ${purchase.transactionHash}; match ${match.id}; payout receipts ${source.payout.receipt.transactionHash}, ${preferred.payout.receipt.transactionHash}`,
    );
  },
);

void test(
  'retry pays the delayed preferred leg without paying the source twice',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release));
    const { prepares } = await f.buyThreshold();
    const match = await f.current();
    const commits = await f.prepare(prepares, match);
    const [sourceCommit, originalPreferredCommit] = commits;
    const source = await f.pay(sourceCommit, match.id);
    assert.equal(source.next.length, 0);

    const afterDeadline = match.terms.deadline + 1n;
    await f.lasna.testClient.setNextBlockTimestamp({
      timestamp: afterDeadline,
    });
    await f.lasna.testClient.mine({ blocks: 1 });
    const stalled = await f.adapter.read();
    assert.partialDeepStrictEqual(stalled.current, {
      id: match.id,
      state: 'COMMITTED',
      decision: 'COMMIT',
      source: 'PAID',
      destination: 'PREPARED',
      stalled: true,
    });
    assert.partialDeepStrictEqual(
      stalled.balances.find(({ chainId }) => chainId === f.preferred.chainId),
      {
        merchant: known(0n),
        maker: known(net),
        makerReserved: net,
        actualMakerReserved: known(net),
      },
    );
    await assert.rejects(f.coordinator.write.expire(), /InvalidExpiry/);

    const retry = await mined(
      f.lasna.client,
      await f.coordinator.write.retryDecision(),
    );
    const requests = f.callbackRequests(retry);
    assert.deepEqual(
      requests.map(({ args }) => args),
      commits.map(({ args }) => args),
    );
    const [retrySource, retryPreferred] = requests;
    assert(retrySource && retryPreferred);
    const replay = await f.deliver(retrySource);
    assert.equal((await assertReportOnly(f, replay)).length, 0);
    assert.equal(await f.source.router.read.status([match.id]), LegState.PAID);
    assert.equal(
      await f.source.token.read.balanceOf([f.source.makerVault]),
      lot,
    );

    await f.preferred.testClient.setNextBlockTimestamp({
      timestamp: afterDeadline,
    });
    const preferred = await f.pay(retryPreferred, match.id);
    assert.equal(preferred.next.length, 0);
    const late = await f.deliver(originalPreferredCommit);
    assert.equal((await assertReportOnly(f, late)).length, 0);
    assert.equal(
      await f.preferred.router.read.status([match.id]),
      LegState.PAID,
    );
    await assertSettled(f, [{ id: match.id, sourceChainId: f.source.chainId }]);
    t.diagnostic(
      `local retry ${retry.transactionHash}; source replay ${replay.receipt.transactionHash}; late preferred callback ${late.receipt.transactionHash}`,
    );
  },
);

void test(
  'automatic consecutive lots use both eligible sources without a new deposit',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release), {
      sourceBalance: 2n * lot,
      secondaryBalance: lot,
      preferredInventory: 3n * net,
    });
    const sourceOrder = [
      f.source.chainId,
      f.source.chainId,
      f.secondary.chainId,
    ];
    const paid: { id: Hex; sourceChainId: number }[] = [];
    let prepares = await f.resume();
    for (const sourceChainId of sourceOrder) {
      const { match, next } = await settleMatch(f, prepares);
      assert.equal(match.terms.sourceChainId, BigInt(sourceChainId));
      paid.push({ id: match.id, sourceChainId });
      prepares = next;
    }
    assert.equal(prepares.length, 0);
    await assertSettled(f, paid);
  },
);

void test(
  'real maker top-up resumes settlement after the first lot exhausts liquidity',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release), {
      sourceBalance: 2n * lot,
    });
    const first = await settleMatch(f, await f.resume());
    assert.equal(
      first.next.length,
      0,
      'depleted maker cannot fund a second lot',
    );
    const waiting = await f.adapter.read();
    assert.equal(waiting.current, null);
    assert.partialDeepStrictEqual(
      waiting.balances.find(({ chainId }) => chainId === f.source.chainId),
      { merchant: known(lot), actualMerchantReserved: known(0n) },
    );
    const { preferred } = f;
    assert.partialDeepStrictEqual(
      waiting.balances.find(({ chainId }) => chainId === preferred.chainId),
      {
        maker: known(0n),
        merchant: known(net),
        actualMakerReserved: known(0n),
      },
    );
    await mined(
      preferred.client,
      await preferred.token.write.mint([preferred.makerAccount.address, net]),
    );
    const deposit = await mined(
      preferred.client,
      await preferred.token.write.transfer([preferred.makerVault, net], {
        account: preferred.makerAccount,
      }),
    );
    const prepares = f.callbackRequests(
      ...(await f.observe({ route: preferred, receipt: deposit })),
    );
    const second = await settleMatch(f, prepares);
    assert.equal(second.next.length, 0);
    await assertSettled(
      f,
      [first, second].map(({ match }) => ({
        id: match.id,
        sourceChainId: f.source.chainId,
      })),
    );
  },
);

void test(
  'a missing payout report is recovered by status callbacks without transferring twice',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release), {
      sourceBalance: lot,
    });
    const prepares = await f.resume();
    const match = await f.current();
    const [sourceCommit, preferredCommit] = await f.prepare(prepares, match);
    assert.equal((await f.pay(sourceCommit, match.id)).next.length, 0);
    const payout = await f.deliver(preferredCommit);
    await f.assertPayout(payout, match.id);
    const transferOnly = await f.observe(payout, { omitReport: true });
    assert.equal(transferOnly.length, 1);
    assert.equal(f.callbackRequests(...transferOnly).length, 0);

    const unsettled = await f.adapter.read();
    assert.partialDeepStrictEqual(unsettled.current, {
      id: match.id,
      state: 'COMMITTED',
      decision: 'COMMIT',
      source: 'PAID',
      destination: 'PREPARED',
    });
    assert.partialDeepStrictEqual(
      unsettled.balances.find(({ chainId }) => chainId === f.preferred.chainId),
      {
        merchant: known(net),
        makerReserved: net,
        actualMakerReserved: known(0n),
      },
    );
    const status = await mined(
      f.lasna.client,
      await f.coordinator.write.requestStatus(),
    );
    const requests = f.callbackRequests(status);
    assert.deepEqual(
      requests.map(({ args }) => args.chainId),
      [BigInt(f.source.chainId), BigInt(f.preferred.chainId)],
    );
    for (const request of requests) {
      assert.equal(
        (await assertReportOnly(f, await f.deliver(request))).length,
        0,
      );
    }
    await assertSettled(f, [{ id: match.id, sourceChainId: f.source.chainId }]);
  },
);

void test(
  'a failed token payout preserves its entitlement and an authorized claim pays once',
  timeout,
  async (t) => {
    const f = await createThresholdFixture((release) => t.after(release), {
      sourceBalance: lot,
    });
    const prepares = await f.resume();
    const match = await f.current();
    const [sourceCommit, preferredCommit] = await f.prepare(prepares, match);
    assert.equal((await f.pay(sourceCommit, match.id)).next.length, 0);

    const { preferred } = f;
    await mined(
      preferred.client,
      await preferred.token.write.setBlockedSender([preferred.makerVault]),
    );
    assert.equal(
      (await assertReportOnly(f, await f.deliver(preferredCommit))).length,
      0,
    );
    assert.equal(
      await preferred.router.read.status([match.id]),
      LegState.COMMITTED_UNPAID,
    );
    const unpaid = await f.adapter.read();
    assert.partialDeepStrictEqual(unpaid.current, {
      id: match.id,
      state: 'COMMITTED',
      decision: 'COMMIT',
      source: 'PAID',
      destination: 'COMMITTED_UNPAID',
    });
    assert.partialDeepStrictEqual(
      unpaid.balances.find(({ chainId }) => chainId === preferred.chainId),
      {
        merchant: known(0n),
        maker: known(net),
        makerReserved: net,
        actualMakerReserved: known(net),
      },
    );

    const [, , outsider] = await preferred.viem.getWalletClients();
    assert(outsider);
    await mined(
      preferred.client,
      await preferred.token.write.setBlockedSender([zeroAddress]),
    );
    await assert.rejects(
      preferred.router.write.claim([match.id], { account: outsider.account }),
      /Unauthorized/,
    );
    const claim = async () => ({
      route: preferred,
      receipt: await mined(
        preferred.client,
        await preferred.router.write.claim([match.id]),
      ),
    });
    const paid = await claim();
    await f.assertPayout(paid, match.id);
    assert.equal(f.callbackRequests(...(await f.observe(paid))).length, 0);
    assert.equal((await assertReportOnly(f, await claim())).length, 0);
    await assertSettled(f, [{ id: match.id, sourceChainId: f.source.chainId }]);
  },
);
