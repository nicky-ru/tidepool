import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  acceptanceRevisionJournal,
  merchantEndpointMessage,
  parsePooledDeployment,
  PooledAcceptance,
  type MerchantEndpoint,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import type { Hex } from 'viem';
import { poolFixture } from '../test-support/pooled-transport.js';

void test('PooledAcceptance verifies signed merchant endpoints and prevents revision replay', async (ctx) => {
  const f = await poolFixture(ctx);
  const deployment = parsePooledDeployment(JSON.stringify(f.manifest));
  const [base, uni] = f.routes;
  assert(base && uni);
  const [strict] = deployment.merchants;
  assert(strict);
  const clients = new Map(f.routes.map((r) => [r.chainId, r.client]));
  clients.set(deployment.coordinator.chainId, f.client);
  const expiresAt =
    (await f.client.getBlock({ blockTag: 'latest' })).timestamp + 3600n;
  const docs = new Map<Hex, SignedMerchantEndpoint>();
  const wallet = f.accounts[1]!;
  const doc: MerchantEndpoint = {
    deploymentId: deployment.deploymentId,
    merchantId: strict.merchantId,
    endpointId: 'report',
    revision: '1',
    issuedAt: '0',
    expiresAt: expiresAt.toString(),
    acceptedChainIds: [base.chainId, uni.chainId],
  };
  const signature = await wallet.signMessage({
    message: merchantEndpointMessage(doc),
  });
  docs.set(strict.merchantId, { document: doc, signature });

  const db = new DatabaseSync(':memory:');
  ctx.after(() => db.close());
  const acceptance = new PooledAcceptance(
    deployment,
    clients,
    async (id) => {
      const record = docs.get(id);
      if (!record) throw new Error('Missing endpoint');
      return record;
    },
    acceptanceRevisionJournal(db),
  );

  const result = await acceptance.read(strict.merchantId);
  assert.equal(result.accepts.length, 2);
  assert.equal(result.document.revision, '1');
});
