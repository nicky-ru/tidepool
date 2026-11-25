import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  acceptanceRevisionJournal,
  merchantEndpointMessage,
  parsePooledDeployment,
  PooledAcceptance,
  treasuryIntentTypedData,
  type MerchantEndpoint,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import { keccak256, stringToHex, type Hex } from 'viem';
import {
  PooledJournal,
  stringify,
} from '../../../apps/merchant-api/src/pooled-journal.js';
import {
  PooledTreasury,
  type PooledTreasuryActions,
} from '../../../apps/merchant-api/src/pooled-treasury.js';
import { feeAmounts } from '../../../apps/merchant-api/src/pooled-policy.js';
import { poolFixture } from '../test-support/pooled-transport.js';

void test('rebuilds authenticated scarcity, settles standing and corrective fills, and rejects an expired quote', async (ctx) => {
  const f = await poolFixture(ctx);
  const deployment = parsePooledDeployment(JSON.stringify(f.manifest));
  const [base, uni] = f.routes;
  assert(base && uni);
  const [strict, flexible] = deployment.merchants;
  assert(strict && flexible);
  const unit = 1_000_000n;
  const clients = new Map(f.routes.map((r) => [r.chainId, r.client]));
  clients.set(deployment.coordinator.chainId, f.client);
  const expiresAt =
    (await f.client.getBlock({ blockTag: 'latest' })).timestamp + 3600n;
  const docs = new Map<Hex, SignedMerchantEndpoint>();
  const mandate = await f.cc.viem.getContractAt(
    'TreasuryMandates',
    deployment.coordinator.mandates,
  );
  for (const [i, merchant] of deployment.merchants.entries()) {
    const { merchantId, owner } = merchant;
    const wallet = f.accounts[i + 1]!;
    const sourceRoutes = i === 0 ? [uni] : [base, uni];
    await f.confirmed(
      await mandate.write.setPolicy(
        [
          merchantId,
          0n,
          sourceRoutes.map((route) => ({
            poolId: deployment.pool.poolId,
            sourceChainId: BigInt(route.chainId),
            sourceVault: route.merchantVaults[i]!.vault,
            destinationChainId: BigInt(
              route === base ? uni.chainId : base.chainId,
            ),
            destinationRecipient: owner,
            operatorRecipient: deployment.operator,
            accumulationThreshold: 50n * unit,
            operatingFloor: 0n,
            grossLot: 50n * unit,
            minimumNet: 49_500_000n,
            maximumFee: 500_000n,
            expiresAt,
          })),
        ],
        { account: wallet.account },
      ),
    );
    const d: MerchantEndpoint = {
      deploymentId: deployment.deploymentId,
      merchantId,
      endpointId: 'report',
      revision: '1',
      issuedAt: '0',
      expiresAt: expiresAt.toString(),
      acceptedChainIds: i === 0 ? [uni.chainId] : [base.chainId, uni.chainId],
      treasury: {
        policyRevision: '1',
        allowRetainLocally: i === 1,
        destinationsInPreferenceOrder:
          i === 0 ? [base.chainId] : [base.chainId, uni.chainId],
      },
    };
    docs.set(merchantId, {
      document: d,
      signature: await wallet.signMessage({
        message: merchantEndpointMessage(d),
      }),
    });
  }
  const funds = 10n ** 16n;
  await f.confirmed(await f.coordinator.write.fundReserve({ value: funds }));
  for (const [i, r] of f.routes.entries()) {
    await f.mined(r.client, await r.router.write.fundReserve({ value: funds }));
    await f.deposit(i, 4, 100n * unit);
  }
  await f.epoch();
  const dir = mkdtempSync(join(tmpdir(), 'r402-step3-'));
  let journal = new PooledJournal(
    join(dir, 'worker.sqlite'),
    deployment.deploymentId,
  );
  ctx.after(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const writes: Hex[] = [];
  const actions: PooledTreasuryActions = {
    async reconcile(chain, vault) {
      const hash = await f.coordinator.write.reconcile([BigInt(chain), vault]);
      await f.flow(hash);
      return hash;
    },
    async open(terms, limits, signature) {
      const hash = await f.coordinator.write.openIntent([
        terms,
        limits,
        signature,
      ]);
      writes.push(hash);
      await f.flow(hash);
      return hash;
    },
    async collect(chain, _vault, matchId) {
      const route = f.routes.find((r) => r.chainId === chain)!;
      const hash = await route.vault.write.collectFee([matchId]);
      const r = await f.mined(route.client, hash);
      const requests = await f.observe(route, r);
      assert.equal(requests.length, 0);
      return hash;
    },
  };
  function acceptance() {
    return new PooledAcceptance(
      deployment,
      clients,
      async (id) => docs.get(id)!,
      acceptanceRevisionJournal(journal.db),
    );
  }
  function worker() {
    return new PooledTreasury(
      deployment,
      clients,
      acceptance(),
      journal,
      actions,
    );
  }
  const offers = await acceptance().read(deployment.merchants[0]!.merchantId);
  assert.deepEqual(
    offers.accepts.map((offer) => offer.network),
    [`eip155:${uni.chainId}`],
  );
  assert.equal(offers.accepts[0]!.payTo, uni.merchantVaults[0]!.vault);
  let service = worker();
  async function refresh() {
    for (let i = 0; i < 4; i++) await service.synchronize();
    return (await service.synchronize(false))!.view;
  }
  async function fund(
    route: NonNullable<typeof base>,
    vault: Hex,
    amount: bigint,
  ) {
    const r = await f.mined(
      route.client,
      await route.token.write.mint([vault, amount]),
    );
    await f.observe(route, r);
  }
  let view = await refresh();
  assert.deepEqual(
    view.signals.map((s) => s.direction),
    ['neutral', 'neutral'],
  );
  assert.equal(
    view.positions.find((p) => p.owner === deployment.providers[0])?.shares,
    200n * unit,
  );
  await fund(base, base.merchantVaults[1]!.vault, 50n * unit);
  view = await refresh();
  assert.equal(writes.length, 0);
  assert.ok(
    view.policies
      .find((p) => p.merchantId === flexible.merchantId)
      ?.evaluations.some(
        (e) => 'reason' in e && e.reason === 'retained_locally',
      ),
  );
  const ownerDocument = docs.get(strict.merchantId)!;
  docs.set(strict.merchantId, {
    ...ownerDocument,
    signature: docs.get(flexible.merchantId)!.signature,
  });
  await fund(uni, uni.merchantVaults[0]!.vault, 50n * unit);
  view = await refresh();
  assert.equal(writes.length, 0);
  assert.ok(
    view.policies[0]?.evaluations.some(
      (e) => 'reason' in e && e.reason === 'merchant_preferences_unavailable',
    ),
  );
  docs.set(strict.merchantId, ownerDocument);
  view = await refresh();
  assert.equal(writes.length, 1);
  assert.deepEqual(
    view.signals.map((s) => s.direction),
    ['scarce', 'excess'],
  );
  assert.equal(view.intents[0]?.status, 'COMPLETED');
  assert.equal(view.intents[0]?.terms.netCredit, 49_850_000n);
  assert.equal(view.fees.filter((e) => e.kind === 'collected').length, 1);
  const pricey = feeAmounts(50n * unit, 'excess', 'scarce');
  const favorable = feeAmounts(50n * unit, 'scarce', 'excess');
  assert.ok(pricey.totalFee > favorable.totalFee);

  journal.close();
  journal = new PooledJournal(
    join(dir, 'worker.sqlite'),
    deployment.deploymentId,
  );
  service = worker();
  assert.deepEqual(
    (await refresh()).signals.map((s) => s.direction),
    ['scarce', 'excess'],
  );
  assert.equal(writes.length, 1);
  await fund(base, base.correctiveVault, 50n * unit);
  await refresh();
  const request = (
    amount: bigint,
    n: string,
    sourceChainId = base.chainId,
  ) => ({
    sourceChainId,
    amount: amount * unit,
    minimumNet: amount * unit - 100_000n,
    maximumFee: 100_000n,
    nonce: keccak256(stringToHex(n)),
  });
  assert.deepEqual(
    await service.quoteCorrective(request(10n, 'wrong', uni.chainId)),
    { reason: 'corrective_vault_insufficient' },
  );
  const old = await service.quoteCorrective(request(25n, 'expired'));
  assert.ok('quote' in old);
  const wallet = f.accounts[4]!;
  const sign = (q: NonNullable<typeof old.quote>) =>
    wallet.signTypedData(treasuryIntentTypedData(q.terms, q.limits));
  const expiredSig = await sign(old.quote);
  const clock = await f.cc.viem.getTestClient();
  await clock.increaseTime({ seconds: 46 });
  await clock.mine({ blocks: 1 });
  assert.deepEqual(
    await service.submitCorrective(
      old.quote.terms.authorizationDigest,
      expiredSig,
    ),
    { reason: 'quote_expired' },
  );

  for (const [amount, expected] of [
    [25n, 'scarce'],
    [20n, 'neutral'],
  ] as const) {
    const q = await service.quoteCorrective(request(amount, String(amount)));
    assert.ok('quote' in q, stringify(q));
    assert.ok(q.quote.terms.netCredit > amount * unit - 100_000n);
    assert.ok(
      'transaction' in
        (await service.submitCorrective(
          q.quote.terms.authorizationDigest,
          await sign(q.quote),
        )),
    );
    view = await refresh();
    assert.equal(view.signals[0]?.direction, expected);
  }
  assert.equal(writes.length, 3);
  assert.equal(
    view.intents.filter(
      (i) => i.terms.authorizationKind === 2 && i.status === 'COMPLETED',
    ).length,
    2,
  );
  assert.equal(view.fees.filter((e) => e.kind === 'collected').length, 3);
  assert.equal(
    view.positions.find((p) => p.owner === deployment.providers[0])?.shares,
    200n * unit,
  );
});
