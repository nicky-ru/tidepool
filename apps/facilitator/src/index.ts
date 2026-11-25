import { pooledFacilitatorCredential } from '@reactive402/shared/testnet-server';
import express, { type ErrorRequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { FacilitatorEngine } from './engine.js';
export { FacilitatorEngine } from './engine.js';
export { SqliteCoordinationStore } from './store.js';
export { DurableBroadcaster, durableSigner } from './signer.js';
export function createFacilitatorApp(
  engine: FacilitatorEngine,
  apiKeys: string | ReadonlyMap<`0x${string}`, string>,
  dynamicKey?: string,
) {
  const credentials =
    typeof apiKeys === 'string'
      ? [[undefined, apiKeys] as const]
      : [...apiKeys.entries()];
  if (
    (!credentials.length && !dynamicKey) ||
    (dynamicKey !== undefined &&
      (dynamicKey.length < 24 || !engine.merchants)) ||
    credentials.some(([, key]) => key.length < 24) ||
    new Set(credentials.map(([, key]) => key)).size !== credentials.length ||
    Boolean(engine.merchants) !== (typeof apiKeys !== 'string')
  )
    throw new Error(
      'Expected distinct, scoped facilitator credentials of at least 24 characters',
    );
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '24kb' }));
  app.get('/health', (_req, res) => {
    res.json({ status: 'running' });
  });
  app.use(async (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const actual = Buffer.from(header);
    const credential = credentials.find(([, key]) => {
      const expected = Buffer.from(`Bearer ${key}`);
      return (
        actual.length === expected.length && timingSafeEqual(actual, expected)
      );
    });
    const dynamicId = /^Bearer (0x[0-9a-f]{64})\.[0-9a-f]{64}$/.exec(
      header,
    )?.[1] as `0x${string}` | undefined;
    const dynamic =
      dynamicKey &&
      dynamicId &&
      engine.merchants &&
      timingSafeEqual(
        actual,
        Buffer.from(
          `Bearer ${pooledFacilitatorCredential(dynamicKey, engine.merchants.deploymentId, dynamicId)}`,
        ),
      );
    if (!credential && !dynamic) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const merchantId = credential?.[0] ?? dynamicId;
    if (
      !credential &&
      req.path === '/settle' &&
      !(await engine.store.rateLimit(
        'permissionless-settlement',
        Date.now(),
        120,
      ))
    ) {
      res.status(429).json({ error: 'rate_limit' });
      return;
    }
    res.locals.merchantId = merchantId;
    if (
      !(await engine.store.rateLimit(
        merchantId ?? 'authenticated-api',
        Date.now(),
        120,
      ))
    ) {
      res.status(429).json({ error: 'rate_limit' });
      return;
    }
    next();
  });
  app.get('/ready', async (_req, res) => {
    try {
      const merchantId = res.locals.merchantId as `0x${string}` | undefined;
      if (merchantId && engine.merchants) {
        if (!(await engine.merchants.routes(merchantId)).length)
          throw new Error('No ready scopes');
      } else await engine.readConfig();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });
  app.get('/supported', async (_req, res) => {
    res.json(
      await engine.getSupported(
        res.locals.merchantId as `0x${string}` | undefined,
      ),
    );
  });
  for (const action of ['verify', 'settle', 'lookup'] as const)
    app.post(`/${action}`, async (req, res) => {
      const body = req.body as {
        paymentPayload?: PaymentPayload;
        paymentRequirements?: PaymentRequirements;
      };
      if (!body.paymentPayload || !body.paymentRequirements) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      res.json(
        await engine[action](
          body.paymentPayload,
          body.paymentRequirements,
          res.locals.merchantId as `0x${string}` | undefined,
        ),
      );
    });
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
    void _next;
    res.status(503).json({
      error: 'payment_unavailable',
      retry:
        'Reuse the same authorization; do not create another payment while status is uncertain.',
    });
  };
  app.use(errors);
  return app;
}

export { makeViemNetworkSigner } from './viem.js';
