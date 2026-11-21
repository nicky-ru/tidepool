import express, { type ErrorRequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { FacilitatorEngine } from './engine.js';
export { FacilitatorEngine } from './engine.js';
export { SqliteCoordinationStore } from './store.js';
export { DurableBroadcaster, durableSigner } from './signer.js';
export function createFacilitatorApp(
  engine: FacilitatorEngine,
  apiKey: string,
) {
  if (apiKey.length < 24)
    throw new Error('Facilitator API key must contain at least 24 characters');
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '24kb' }));
  app.get('/health', (_req, res) => {
    res.json({ status: 'running' });
  });
  app.use(async (req, res, next) => {
    const actual = Buffer.from(req.get('authorization') ?? ''),
      expected = Buffer.from(`Bearer ${apiKey}`);
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (!(await engine.store.rateLimit('authenticated-api', Date.now(), 120))) {
      res.status(429).json({ error: 'rate_limit' });
      return;
    }
    next();
  });
  app.get('/ready', async (_req, res) => {
    try {
      await engine.readConfig();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });
  app.get('/supported', async (_req, res) => {
    res.json(await engine.getSupported());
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
        await engine[action](body.paymentPayload, body.paymentRequirements),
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
