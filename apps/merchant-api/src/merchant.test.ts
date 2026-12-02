import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { privateKeyToAccount } from 'viem/accounts';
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
import { fixture } from '@reactive402/testkit';
import { createMerchantApp, ConfigReader } from './index.js';
import { SqliteResourceStore } from './store.js';
import type { RecoverableFacilitatorClient } from './gateway.js';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
async function setup() {
  const snapshot = fixture();
  snapshot.config.fetchedAt = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'reactive402-merchant-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteResourceStore(join(dir, 'resource.sqlite'));
  cleanup.push(() => store.close());
  let available = true;
  let clock = Date.now();
  let charges = 0;
  let beforeVerify = () => {};
  let afterSettle = () => {};
  const results = new Map<string, SettleResponse>();
  const gateway: RecoverableFacilitatorClient = {
    getSupported: async () => ({
      kinds: snapshot.config.chains.map((c) => ({
        x402Version: 2,
        scheme: 'exact',
        network: c.network,
      })),
      extensions: [],
      signers: {},
    }),
    verify: async () => {
      beforeVerify();
      return { isValid: true };
    },
    settle: async (p, r) => {
      const key = String(p.payload.signature);
      const previous = results.get(key);
      if (previous) return previous;
      charges++;
      const result = {
        success: true,
        transaction: `0x${'ab'.repeat(32)}`,
        network: r.network,
      };
      results.set(key, result);
      afterSettle();
      return result;
    },
    lookup: async (p) => ({
      result: results.get(String(p.payload.signature)) ?? null,
      pending: false,
    }),
  };
  const reader = new ConfigReader(
    async () => {
      if (!available) throw new Error('RPC unavailable');
      return structuredClone(snapshot.config);
    },
    () => clock,
  );
  const app = createMerchantApp({
    config: reader,
    facilitator: gateway,
    store,
    facilitatorUrl: 'http://127.0.0.1:3002',
  });
  const server = await new Promise<Server>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  return {
    snapshot,
    store,
    reader,
    url: `http://127.0.0.1:${address.port}`,
    charges: () => charges,
    advance: () => (clock += 31000),
    unavailable: () => (available = false),
    onVerify: (fn: () => void) => (beforeVerify = fn),
    onSettle: (fn: () => void) => (afterSettle = fn),
  };
}
async function quote(url: string) {
  const res = await fetch(`${url}/report`);
  expect(res.status).toBe(402);
  const header = res.headers.get('payment-required');
  expect(header).not.toBeNull();
  return decodePaymentRequiredHeader(header!);
}
async function sign(requirement: PaymentRequirements): Promise<PaymentPayload> {
  const account = privateKeyToAccount(`0x${'33'.repeat(32)}`);
  const signed = await new ExactEvmScheme(account).createPaymentPayload(
    2,
    requirement,
  );
  return { x402Version: 2, accepted: requirement, payload: signed.payload };
}
test('official middleware exports exact six-chain requirements while treasury paused', async () => {
  const t = await setup();
  t.snapshot.config.paused = true;
  const q = await quote(t.url);
  expect(q.accepts).toHaveLength(6);
  expect(q.accepts[0]).toMatchObject({
    amount: '10000',
    extra: { name: 'USD Coin', version: '2', revision: '1' },
  });
  const exported = await fetch(`${t.url}/accepts`).then((r) => r.json());
  expect(exported).toMatchObject({
    revision: '1',
    facilitatorUrl: 'http://127.0.0.1:3002',
  });
});
test('old quote invalidated before settlement is not charged', async () => {
  const t = await setup();
  const q = await quote(t.url),
    p = await sign(q.accepts[0]!);
  t.snapshot.config.chains[0]!.acceptedForPayments = false;
  t.snapshot.config.revision = 2n;
  const response = await fetch(`${t.url}/report`, {
    headers: { 'payment-signature': encodePaymentSignatureHeader(p) },
  });
  expect(response.status).toBe(402);
  expect(t.charges()).toBe(0);
  const fresh = decodePaymentRequiredHeader(
    response.headers.get('payment-required')!,
  );
  expect(fresh.accepts).toHaveLength(5);
  expect(fresh.accepts[0]!.extra?.revision).toBe('2');
});
test('configuration changes during verification abort before charge', async () => {
  const t = await setup();
  const q = await quote(t.url),
    p = await sign(q.accepts[0]!);
  t.onVerify(() => {
    t.snapshot.config.revision = 2n;
  });
  const response = await fetch(`${t.url}/report`, {
    headers: { 'payment-signature': encodePaymentSignatureHeader(p) },
  });
  expect(response.status).toBe(402);
  expect(t.charges()).toBe(0);
});
test('settled purchase survives acceptance changes, RPC failure and duplicate request', async () => {
  const t = await setup();
  const q = await quote(t.url),
    p = await sign(q.accepts[0]!);
  t.onSettle(() => {
    t.snapshot.config.chains[0]!.acceptedForPayments = false;
    t.snapshot.config.revision = 2n;
  });
  const headers = { 'payment-signature': encodePaymentSignatureHeader(p) };
  const first = await fetch(`${t.url}/report`, { headers });
  expect(first.status).toBe(200);
  const body = await first.json();
  t.unavailable();
  const second = await fetch(`${t.url}/report`, { headers });
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(body);
  expect(t.charges()).toBe(1);
});
test('stale configuration and failed refresh do not extend freshness', async () => {
  const t = await setup();
  await quote(t.url);
  t.snapshot.config.fetchedAt = Date.now() - 31000;
  t.advance();
  t.unavailable();
  expect((await fetch(`${t.url}/report`)).status).toBe(503);
  expect(t.charges()).toBe(0);
});

test('paid report history scopes receipts, deduplicates replays and finds older payments', async () => {
  const { url, store } = await setup();
  const requirement = (await quote(url)).accepts[0]!;
  const payload = await sign(requirement);
  const report = {
    schema: 'reactive402.merchant-report.v2',
    deploymentId: 'deployment',
    merchantId: 'merchant',
  };
  const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0');
  const chainId = Number(requirement.network.split(':')[1]);
  function prepare(key: string, scope = report) {
    store.prepare(key, JSON.stringify(scope), payload, requirement);
  }
  function settle(key: string, n: number, success = true) {
    store.settled(key, {
      network: requirement.network,
      transaction: hash(n),
      success,
    });
  }
  for (let i = 1; i <= 22; i++) {
    prepare(String(i));
    settle(String(i), i);
  }
  prepare('replay');
  settle('replay', 22);
  prepare('pending');
  prepare('failed');
  settle('failed', 23, false);
  prepare('other merchant', { ...report, merchantId: 'other' });
  settle('other merchant', 24);
  prepare('other deployment', { ...report, deploymentId: 'other' });
  settle('other deployment', 25);
  const history = store.paidReceipts(report.deploymentId, report.merchantId);
  expect(history.map((r) => r.transactionHash)).toEqual(
    Array.from({ length: 20 }, (_, i) => hash(22 - i)),
  );
  const detail = (id: number, tx: string) =>
    store.paidReceipts(report.deploymentId, report.merchantId, {
      chainId: id,
      hash: tx,
    });
  expect(detail(chainId, hash(1))).toEqual([
    {
      chainId,
      transactionHash: hash(1),
      amount: requirement.amount,
      vault: requirement.payTo,
    },
  ]);
  expect(detail(chainId, hash(24))).toEqual([]);
  expect(detail(chainId + 1, hash(1))).toEqual([]);
});
