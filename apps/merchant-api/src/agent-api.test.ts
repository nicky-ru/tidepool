import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import express from 'express';
import { afterEach, expect, test } from 'vitest';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import {
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import { privateKeyToAccount } from 'viem/accounts';
import { zeroHash, type Hex } from 'viem';
import { mountSetupRoutes } from './agent-api.js';
import {
  agentPreferenceMessage,
  type AgentPreference,
} from './agent-preferences.js';
import { SqliteAgentSetupStore, type AgentSetupStore } from './agent-store.js';
import {
  PostgresMerchantStore,
  type PgClientLike,
  type PgPoolLike,
} from './pg-store.js';
import type { AgentPlan, AgentRequest } from './agent-actions.js';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledTestnetDeployment,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  setupOrderMessage,
  setupQuoteId,
  type SetupQuote,
} from './agent-checkout.js';

const buyer = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex);
const seller = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex);
const request: AgentRequest = {
  owner: buyer.address,
  floor: '0',
  trigger: '10000',
  lot: '10000',
  maximumFee: '100',
  validityHours: 24,
};
const fee: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:31337',
  asset: '0x0000000000000000000000000000000000000001',
  payTo: seller.address,
  amount: '10000',
  maxTimeoutSeconds: 300,
  extra: { name: 'USDC', version: '2', endpointId: 'treasury-setup' },
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0)) await done();
});

function fakePgPool(db: DatabaseSync): PgPoolLike {
  let lock = Promise.resolve();
  const exec = async <T = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<{ rows: T[]; rowCount: number | null }> => {
    const normalized = sql
      .replace(/::text/g, '')
      .replace(/\s+FOR UPDATE\b/gi, '')
      .replace(/\$\d+/g, '?')
      .trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(normalized)) {
      db.exec(normalized);
      return { rows: [], rowCount: 0 };
    }
    if (/^CREATE TABLE/i.test(normalized)) {
      db.exec(normalized);
      return { rows: [], rowCount: 0 };
    }
    try {
      const stmt = db.prepare(normalized);
      const args = values as (string | number | bigint | null)[];
      if (/^SELECT\b/i.test(normalized)) {
        const rows = stmt.all(...args) as unknown as T[];
        return { rows, rowCount: rows.length };
      }
      const info = stmt.run(...args);
      return { rows: [], rowCount: Number(info.changes) };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('UNIQUE constraint failed')
      ) {
        throw Object.assign(new Error(error.message), { code: '23505' });
      }
      throw error;
    }
  };
  return {
    query: exec,
    connect: async (): Promise<PgClientLike> => {
      let release!: () => void;
      const prev = lock;
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      return { query: exec, release };
    },
  };
}

async function fixture(
  backend: 'sqlite' | 'postgres' = 'sqlite',
  customActions?: Parameters<typeof mountSetupRoutes>[1]['actions'],
) {
  const db = new DatabaseSync(':memory:');
  const pgStore =
    backend === 'postgres' ? new PostgresMerchantStore(fakePgPool(db)) : null;
  const setupStore: AgentSetupStore = pgStore ?? new SqliteAgentSetupStore(db);
  const app = express();
  app.use(express.json());
  let clock = Math.floor(Date.now() / 1000),
    charges = 0,
    loseResponse = false;
  const settled = new Map<string, SettleResponse>();
  mountSetupRoutes(app, {
    store: setupStore,
    deploymentId: zeroHash,
    fee: async () => fee,
    now: () => clock,
    actions: customActions ?? {
      prepare: async (r) => ({
        request: r as AgentRequest,
        deploymentId: zeroHash,
        merchantId: zeroHash,
        sourceChainId: 31337,
        destinationChainId: 31338,
        expectedRevision: '0',
        expiresAt: String(clock + 86400),
        sourceVault: null,
        policyRevision: null,
        preferencesPublished: false,
        depositId: null,
        receipts: {},
        previewBlocks: { '31337': '0' },
      }),
      next: async (plan) =>
        plan.receipts.vault
          ? { kind: 'complete' }
          : {
              kind: 'transaction',
              chainId: 31337,
              step: 'vault',
              to: buyer.address,
              data: '0x',
              value: '0',
            },
      confirm: async (plan, _action, { hash }) => ({
        ...plan,
        receipts: { vault: hash as Hex },
      }),
    },
    gateway: {
      getSupported: async () => ({ kinds: [], extensions: [], signers: {} }),
      verify: async () => ({ isValid: true }),
      lookup: async (p) => ({
        result: settled.get(String(p.payload.signature)) ?? null,
        pending: false,
      }),
      settle: async (p, r) => {
        const key = String(p.payload.signature);
        let result = settled.get(key);
        if (!result) {
          result = {
            success: true,
            network: r.network,
            transaction: zeroHash,
            payer: buyer.address,
          };
          settled.set(key, result);
          charges++;
        }
        if (loseResponse) {
          loseResponse = false;
          throw Error('response lost after settlement');
        }
        return result;
      },
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('no listener');
  const url = 'http://127.0.0.1:' + address.port + '/treasury-setups';
  const http = (
    path = '',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const preview = async () =>
    (await (await http('/preview', request)).json()) as {
      quote: SetupQuote;
      plan: AgentPlan;
    };
  const pay = async (quote: SetupQuote) => {
    const challenge = await http('', { quoteId: quote.id });
    expect(challenge.status).toBe(402);
    const requirement = decodePaymentRequiredHeader(
      challenge.headers.get('payment-required')!,
    ).accepts[0]!;
    const { payload } = await new ExactEvmScheme(buyer).createPaymentPayload(
      2,
      requirement,
    );
    const payment: PaymentPayload = {
      x402Version: 2,
      accepted: requirement,
      payload,
    };
    const nonce = (payload.authorization as { nonce: Hex }).nonce;
    const signature = (id: Hex) =>
      buyer.signMessage({
        message: setupOrderMessage(
          id,
          requirement.network,
          requirement.asset,
          nonce,
        ),
      });
    const headers = {
      'payment-signature': encodePaymentSignatureHeader(payment),
    };
    return {
      headers,
      signature,
      checkout: async (id = quote.id) =>
        http('', { quoteId: id, orderSignature: await signature(id) }, headers),
    };
  };
  return {
    http,
    preview,
    pay,
    pgStore,
    charges: () => charges,
    lose: () => {
      loseResponse = true;
    },
    expire: () => {
      clock += 301;
    },
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`[${backend}] setup fee binds one immutable quote to one payment, credential and resumable verified job`, async () => {
    const t = await fixture(backend);
    const [first, second] = await Promise.all([t.preview(), t.preview()]);
    expect(first.quote.id).not.toBe(second.quote.id);
    expect(setupQuoteId(first.quote, first.plan)).toBe(first.quote.id);
    expect(
      setupQuoteId(
        { ...first.quote, request: { ...request, maximumFee: '101' } },
        first.plan,
      ),
    ).not.toBe(first.quote.id);
    const payment = await t.pay(first.quote);
    const wrongOrder = await t.http(
      '',
      {
        quoteId: second.quote.id,
        orderSignature: await payment.signature(first.quote.id),
      },
      payment.headers,
    );
    expect(wrongOrder.status).toBe(403);
    expect(t.charges()).toBe(0);
    const [a, b] = await Promise.all([payment.checkout(), payment.checkout()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const job = await a.json();
    expect(await b.json()).toEqual(job);
    expect(t.charges()).toBe(1);
    expect((await payment.checkout(second.quote.id)).status).toBe(409);
    const path = '/' + job.jobId;
    expect((await t.http(path)).status).toBe(403);
    const h = { authorization: 'Bearer ' + job.accessToken };
    expect((await (await t.http(path, undefined, h)).json()).action.step).toBe(
      'vault',
    );
    const proof = { hash: zeroHash };
    const [c, d] = await Promise.all([
      t.http(path + '/steps/vault', proof, h),
      t.http(path + '/steps/vault', proof, h),
    ]);
    expect(c.status).toBe(200);
    expect(d.status).toBe(200);
    expect((await c.json()).action.kind).toBe('complete');
    expect(
      (await t.http(path + '/steps/vault', { hash: '0x' + 'ef'.repeat(32) }, h))
        .status,
    ).toBe(409);
  });

  test(`[${backend}] lost paid response recovers after expiry while expired unpaid quote cannot settle`, async () => {
    const t = await fixture(backend);
    const first = await t.preview(),
      next = await t.preview();
    const payment = await t.pay(first.quote),
      unpaid = await t.pay(next.quote);
    t.lose();
    expect((await payment.checkout()).status).toBe(503);
    t.expire();
    expect((await payment.checkout()).status).toBe(200);
    expect((await unpaid.checkout()).status).toBe(409);
    expect(t.charges()).toBe(1);
  });
}

test('PostgresMerchantStore persists signed agent preferences and includes setup receipts', async () => {
  const db = new DatabaseSync(':memory:');
  cleanup.push(async () => db.close());
  const store = new PostgresMerchantStore(fakePgPool(db));
  const prefs = store.preferenceStore();
  const merchant = derivedPooledMerchant(
    pooledTestnetDeployment.deploymentId,
    buyer.address,
  );
  const now = 1_700_000_000n;
  const doc: AgentPreference = {
    deploymentId: pooledTestnetDeployment.deploymentId,
    merchantId: merchant.merchantId,
    owner: buyer.address,
    policyRevision: '1',
    destinationChainId: pooledTestnetDeployment.routes[1]!.chainId,
    expiresAt: (now + 3600n).toString(),
  };
  const validSig = await buyer.signMessage({
    message: agentPreferenceMessage(doc),
  });
  const wrongSig = await seller.signMessage({
    message: agentPreferenceMessage(doc),
  });
  await expect(prefs.publish(doc, wrongSig)).rejects.toThrow(
    'Invalid agent preference signature',
  );
  await prefs.publish(doc, validSig);
  expect(await prefs.read(pooledTestnetDeployment, merchant, 1n, now)).toEqual({
    policyRevision: '1',
    destinationsInPreferenceOrder: [pooledTestnetDeployment.routes[1]!.chainId],
    allowRetainLocally: false,
  });
  expect(
    await prefs.read(pooledTestnetDeployment, merchant, 1n, now + 3601n),
  ).toBeNull();

  const quote = {
    id: zeroHash,
    deploymentId: pooledTestnetDeployment.deploymentId,
    expiresAt: Number(now + 300n),
    fee: {
      network: 'eip155:84532',
      payTo: seller.address,
      amount: '10000',
      extra: {
        deploymentId: pooledTestnetDeployment.deploymentId,
        merchantId: merchant.merchantId,
        endpointId: 'treasury-setup',
      },
    },
  };
  await store.createJob({
    id: zeroHash,
    deploymentId: pooledTestnetDeployment.deploymentId,
    quote: JSON.stringify(quote),
    plan: '{}',
    token: 'tok',
  });
  const txHash = ('0x' + 'ab'.repeat(32)) as Hex;
  await store.saveReceipt(
    zeroHash,
    JSON.stringify({
      success: true,
      network: 'eip155:84532',
      transaction: txHash,
    }),
  );
  expect(
    await store.paidReceipts(
      pooledTestnetDeployment.deploymentId,
      merchant.merchantId,
    ),
  ).toEqual([
    {
      service: 'Tidepool treasury setup',
      chainId: 84532,
      transactionHash: txHash,
      vault: seller.address,
      amount: '10000',
    },
  ]);
});

test('PostgresMerchantStore fast-paths matching recordRevision and persists endpoints', async () => {
  const db = new DatabaseSync(':memory:');
  cleanup.push(async () => db.close());
  const pool = fakePgPool(db);
  let connectCount = 0;
  const countingPool: PgPoolLike = {
    query: pool.query,
    connect: async () => {
      connectCount++;
      return pool.connect();
    },
  };
  const store = new PostgresMerchantStore(countingPool);
  const scope = 'scope:1';
  await store.recordRevision(scope, '1', 'digest-1');
  expect(connectCount).toBe(1);
  // Matching (revision, digest) hits fast read-only query without connect/BEGIN.
  await store.recordRevision(scope, '1', 'digest-1');
  expect(connectCount).toBe(1);
  // Conflicting digest or lower revision falls through to transaction and throws.
  await expect(store.recordRevision(scope, '1', 'digest-2')).rejects.toThrow(
    'replay or conflict',
  );
  expect(connectCount).toBe(2);

  const merchant = derivedPooledMerchant(
    pooledTestnetDeployment.deploymentId,
    buyer.address,
  );
  expect(await store.load(merchant.merchantId)).toBeNull();
  const doc = {
    deploymentId: pooledTestnetDeployment.deploymentId,
    merchantId: merchant.merchantId,
    endpointId: 'report' as const,
    owner: buyer.address,
    revision: '1',
    issuedAt: '1700000000',
    expiresAt: '1700003600',
    acceptedChainIds: [84532],
    treasury: {
      policyRevision: '1',
      destinationsInPreferenceOrder: [1301],
      allowRetainLocally: false,
    },
  };
  const record: SignedMerchantEndpoint = {
    document: doc,
    signature: await buyer.signMessage({
      message: merchantEndpointMessage(doc),
    }),
  };
  expect(await store.save(merchant.merchantId, record)).toEqual({
    status: 200,
    record,
  });
  expect(await store.load(merchant.merchantId)).toEqual(record);
  expect(
    await store.save(merchant.merchantId, {
      ...record,
      document: { ...doc, acceptedChainIds: [84532, 1301] },
    }),
  ).toEqual({ status: 409 });
});

test('setup routes progress through preferences and endpoint signature steps', async () => {
  const clock = Math.floor(Date.now() / 1000);
  const savedEndpoints: SignedMerchantEndpoint[] = [];
  const t = await fixture('sqlite', {
    prepare: async (r) => ({
      request: r as AgentRequest,
      deploymentId: zeroHash,
      merchantId: zeroHash,
      sourceChainId: 31337,
      destinationChainId: 31338,
      expectedRevision: '0',
      expiresAt: String(clock + 86400),
      sourceVault: buyer.address,
      policyRevision: '1',
      preferencesPublished: false,
      endpointPublished: false,
      endpointRevision: '1',
      endpointIssuedAt: String(clock),
      endpointAcceptedChainIds: [31337],
      depositId: null,
      receipts: {},
      previewBlocks: { '31337': '0' },
    }),
    next: async (plan) =>
      !plan.preferencesPublished
        ? { kind: 'signature', step: 'preferences', message: 'pref-msg' }
        : !plan.endpointPublished
          ? { kind: 'signature', step: 'endpoint', message: 'endpoint-msg' }
          : { kind: 'complete' },
    confirm: async (plan, action, { signature }) => {
      if (action.kind !== 'signature' || !signature)
        throw Error('Expected signature');
      if (action.step === 'preferences')
        return { ...plan, preferencesPublished: true };
      savedEndpoints.push({
        document: {
          deploymentId: zeroHash,
          merchantId: zeroHash,
          endpointId: 'report',
          owner: buyer.address,
          revision: '1',
          issuedAt: String(clock),
          expiresAt: plan.expiresAt,
          acceptedChainIds: [31337],
        },
        signature,
      });
      return { ...plan, endpointPublished: true };
    },
  });
  const first = await t.preview();
  const payment = await t.pay(first.quote);
  const job = (await (await payment.checkout()).json()) as {
    jobId: Hex;
    accessToken: string;
  };
  const h = { authorization: 'Bearer ' + job.accessToken };
  const firstStatus = (await (
    await t.http('/' + job.jobId, undefined, h)
  ).json()) as { action: { step: string } };
  expect(firstStatus.action.step).toBe('preferences');
  const prefSig = await buyer.signMessage({ message: 'pref-msg' });
  const afterPref = (await (
    await t.http(
      '/' + job.jobId + '/steps/preferences',
      { signature: prefSig },
      h,
    )
  ).json()) as { action: { step: string } };
  expect(afterPref.action.step).toBe('endpoint');
  const endpointSig = await buyer.signMessage({ message: 'endpoint-msg' });
  const afterEndpoint = (await (
    await t.http(
      '/' + job.jobId + '/steps/endpoint',
      { signature: endpointSig },
      h,
    )
  ).json()) as { action: { kind: string } };
  expect(afterEndpoint.action.kind).toBe('complete');
  expect(savedEndpoints).toHaveLength(1);
});
