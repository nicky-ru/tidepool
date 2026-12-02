import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import {
  keccak256,
  verifyTypedData,
  type TypedDataDefinition,
  type Hex,
} from 'viem';
import type { FacilitatorEvmSigner } from '@x402/evm';
import type { PaymentRequirements } from '@x402/core/types';
import { fixture } from '@reactive402/testkit';
import { paymentOptions } from '@reactive402/shared';
import { createFacilitatorApp } from './index.js';
import { FacilitatorEngine } from './engine.js';
import { SqliteCoordinationStore, paymentIdentity } from './store.js';
import {
  DurableBroadcaster,
  durableSigner,
  type RawTransport,
} from './signer.js';
import { signedTestPayment, testSponsor, testHash } from './testing.js';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
function db() {
  const dir = mkdtempSync(join(tmpdir(), 'reactive402-store-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db.sqlite');
  const store = new SqliteCoordinationStore(path);
  cleanup.push(() => store.close());
  return { store, path };
}
function reads(
  token: Hex,
): Omit<
  FacilitatorEvmSigner,
  'writeContract' | 'sendTransaction' | 'waitForTransactionReceipt'
> {
  return {
    getAddresses: () => [testSponsor.address],
    getCode: async ({ address }) =>
      address.toLowerCase() === token.toLowerCase() ? '0x6000' : undefined,
    verifyTypedData: (args) =>
      verifyTypedData(
        args as TypedDataDefinition & { address: Hex; signature: Hex },
      ),
    readContract: async () => undefined,
  };
}
function transport() {
  const sent: Hex[] = [];
  const raw: RawTransport = {
    pendingNonce: async () => 7,
    fees: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
    sign: (e) =>
      testSponsor.signTransaction({
        chainId: e.chainId,
        nonce: e.nonce,
        to: e.to,
        data: e.data,
        gas: BigInt(e.gas),
        maxFeePerGas: BigInt(e.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(e.maxPriorityFeePerGas),
        type: 'eip1559',
      }),
    broadcast: async (data) => {
      sent.push(data);
      return keccak256(data);
    },
    receipt: async () => ({ status: 'success' }),
  };
  return { raw, sent };
}
test('SDK validates real EIP712 signatures for six networks and denies wrong domain/recipient', async () => {
  const { store } = db();
  const s = fixture();
  s.config.fetchedAt = Date.now();
  const engine = new FacilitatorEngine(
    store,
    async () => s.config,
    s.config.chains.map((c) => ({
      network: c.network,
      signer: () => ({
        ...reads(c.token),
        writeContract: async () => testHash,
        sendTransaction: async () => {
          throw new Error('Forbidden');
        },
        waitForTransactionReceipt: async () => ({ status: 'success' }),
      }),
    })),
  );
  expect((await engine.getSupported()).kinds).toHaveLength(6);
  for (const requirements of paymentOptions(s.config, Date.now())) {
    const payload = await signedTestPayment(requirements);
    expect((await engine.verify(payload, requirements)).isValid).toBe(true);
    const altered = {
      ...requirements,
      extra: { ...requirements.extra, version: 'wrong' },
    };
    expect((await engine.verify(payload, altered)).isValid).toBe(false);
    const forged = {
      ...payload,
      payload: { ...payload.payload, signature: `0x${'12'.repeat(65)}` },
    };
    expect((await engine.verify(forged, requirements)).isValid).toBe(false);
    const auth = payload.payload.authorization as Record<string, unknown>;
    expect(
      (
        await engine.verify(
          {
            ...payload,
            payload: {
              ...payload.payload,
              authorization: { ...auth, to: s.config.maker },
            },
          },
          requirements,
        )
      ).isValid,
    ).toBe(false);
  }
});
test('same authorization across instances settles once; pending raw bytes survive lost response and restart', async () => {
  const { store, path } = db(),
    other = new SqliteCoordinationStore(path);
  cleanup.push(() => other.close());
  const s = fixture();
  s.config.fetchedAt = Date.now();
  const requirement = paymentOptions(s.config, Date.now())[0]!;
  const payment = await signedTestPayment(requirement);
  const net = transport();
  let receiptAvailable = false;
  net.raw.receipt = async () => {
    if (!receiptAvailable) throw new Error('receipt unavailable');
    return { status: 'success' };
  };
  net.raw.broadcast = async (raw) => {
    net.sent.push(raw);
    throw new Error('response lost after submission');
  };
  const build = (db: SqliteCoordinationStore) => {
    const b = new DurableBroadcaster(db, 84532, testSponsor.address, net.raw);
    return new FacilitatorEngine(db, async () => s.config, [
      {
        network: 'eip155:84532',
        signer: (key) => durableSigner(reads(requirement.asset), b, key),
        resume: async (key) => {
          const row = db.transaction(key);
          if (row?.raw) await b.send(key, row.envelope.to, row.envelope.data);
        },
      },
    ]);
  };
  const first = await build(store).settle(payment, requirement);
  expect(first.success).toBe(false);
  expect(first.errorReason).toBe('settlement_pending');
  const row = store.transaction(paymentIdentity(payment, requirement))!;
  expect(row.envelope.nonce).toBe(7);
  expect(row.hash).toBe(keccak256(row.raw!));
  receiptAvailable = true;
  s.config.chains[0]!.acceptedForPayments = false;
  s.config.revision = 2n;
  const recovered = await build(other).settle(payment, requirement);
  expect(recovered.success).toBe(true);
  expect(new Set(net.sent).size).toBe(1);
  const count = net.sent.length;
  expect(await build(store).settle(payment, requirement)).toEqual(recovered);
  expect(net.sent).toHaveLength(count);
});
test('transactional nonce allocation across concurrent database connections and unchanged replay terms', async () => {
  const { store, path } = db(),
    other = new SqliteCoordinationStore(path);
  cleanup.push(() => other.close());
  const net = transport(),
    a = new DurableBroadcaster(store, 84532, testSponsor.address, net.raw),
    b = new DurableBroadcaster(other, 84532, testSponsor.address, net.raw);
  for (const key of ['a', 'b']) store.admit(key, key);
  await Promise.all([
    a.send('a', testSponsor.address, '0x1234'),
    b.send('b', testSponsor.address, '0xabcd'),
  ]);
  expect(
    [
      store.transaction('a')!.envelope.nonce,
      store.transaction('b')!.envelope.nonce,
    ].sort(),
  ).toEqual([7, 8]);
  await expect(a.send('a', testSponsor.address, '0x5678')).rejects.toThrow(
    'mismatch',
  );
  expect(net.sent).toHaveLength(2);
});
test('HTTP authorization, body validation and sponsorship scoping', async () => {
  const { store } = db();
  const s = fixture();
  s.config.fetchedAt = Date.now();
  const c = s.config.chains[0]!,
    net = transport(),
    b = new DurableBroadcaster(store, c.chainId, testSponsor.address, net.raw);
  const engine = new FacilitatorEngine(store, async () => s.config, [
    {
      network: c.network,
      signer: (key) => durableSigner(reads(c.token), b, key),
    },
  ]);
  const app = createFacilitatorApp(engine, 'local-test-api-key-32-characters');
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
  if (!address || typeof address === 'string') throw new Error('listen failed');
  const url = `http://127.0.0.1:${address.port}`;
  expect((await fetch(`${url}/supported`)).status).toBe(401);
  const headers = {
    authorization: 'Bearer local-test-api-key-32-characters',
    'content-type': 'application/json',
  };
  expect((await fetch(`${url}/supported`, { headers })).status).toBe(200);
  const req = paymentOptions(s.config, Date.now())[0]!,
    payload = await signedTestPayment(req);
  const forbidden: PaymentRequirements = { ...req, amount: '99999' };
  const res = await fetch(`${url}/verify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      paymentPayload: payload,
      paymentRequirements: forbidden,
    }),
  });
  expect(await res.json()).toMatchObject({ isValid: false });
  expect(net.sent).toHaveLength(0);
});

test('merchant credentials scope discovery, payment sponsorship and durable replay', async () => {
  const { store } = db();
  const state = fixture();
  state.config.fetchedAt = Date.now();
  const [routeA, routeB] = paymentOptions(state.config, Date.now());
  const first = `0x${'17'.repeat(32)}` as const;
  const second = `0x${'28'.repeat(32)}` as const;
  const deploymentId = `0x${'39'.repeat(32)}`;
  const scope = (option: PaymentRequirements, merchantId: Hex) => ({
    ...option,
    extra: { ...option.extra, merchantId, deploymentId, endpointId: 'report' },
  });
  const a = scope(routeA!, first);
  const b = scope(routeB!, second);
  const network = transport();
  const broadcaster = new DurableBroadcaster(
    store,
    Number(a.network.split(':')[1]),
    testSponsor.address,
    network.raw,
  );
  let accepting = true;
  const engine = new FacilitatorEngine(
    store,
    async () => {
      throw new Error('Legacy registry is disabled');
    },
    [
      {
        network: a.network,
        signer: (key) => durableSigner(reads(a.asset as Hex), broadcaster, key),
      },
      {
        network: b.network,
        signer: (key) => durableSigner(reads(b.asset as Hex), broadcaster, key),
      },
    ],
    Date.now,
    {
      deploymentId,
      routes: async (id) => (id === first ? (accepting ? [a] : []) : [b]),
      setupService: { merchantId: first, network: a.network },
    },
  );
  const firstKey = 'first-merchant-facilitator-key';
  const secondKey = 'second-merchant-facilitator-key';
  const app = createFacilitatorApp(
    engine,
    new Map([
      [first, firstKey],
      [second, secondKey],
    ]),
  );
  const server = await new Promise<Server>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing facilitator listener');
  const url = 'http://127.0.0.1:' + address.port;
  const request = (key: string, route: string, body?: unknown) =>
    fetch(url + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + key,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  expect(await (await request(secondKey, '/supported')).json()).toMatchObject({
    kinds: [{ network: b.network }],
  });
  const setup = { ...a, extra: { ...a.extra, endpointId: 'treasury-setup' } };
  const setupBody = {
    paymentPayload: await signedTestPayment(setup),
    paymentRequirements: setup,
  };
  expect(
    await (await request(firstKey, '/verify', setupBody)).json(),
  ).toMatchObject({ isValid: true });
  expect(
    await (await request(secondKey, '/verify', setupBody)).json(),
  ).toMatchObject({ isValid: false });
  const otherPayee = {
    ...b,
    extra: { ...b.extra, endpointId: 'treasury-setup' },
  };
  expect(
    await (
      await request(secondKey, '/verify', {
        paymentPayload: await signedTestPayment(otherPayee),
        paymentRequirements: otherPayee,
      })
    ).json(),
  ).toMatchObject({ isValid: false });
  const payload = await signedTestPayment(a);
  const body = { paymentPayload: payload, paymentRequirements: a };
  expect(
    await (await request(secondKey, '/verify', body)).json(),
  ).toMatchObject({ isValid: false });
  expect((await request(secondKey, '/lookup', body)).ok).toBe(false);
  const paid = await request(firstKey, '/settle', body);
  expect(await paid.json()).toMatchObject({
    success: true,
    network: a.network,
  });
  accepting = false;
  expect(await (await request(firstKey, '/lookup', body)).json()).toMatchObject(
    { result: { success: true, network: a.network } },
  );
  expect(await (await request(firstKey, '/settle', body)).json()).toMatchObject(
    { success: true, network: a.network },
  );
  expect(network.sent).toHaveLength(1);
});
