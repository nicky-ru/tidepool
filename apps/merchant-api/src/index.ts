import express, { type ErrorRequestHandler } from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import {
  decodePaymentSignatureHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { paymentOptions, type TreasuryConfig } from '@reactive402/shared';
import { responseKey, type ResourceStore } from './store.js';
import type { RecoverableFacilitatorClient } from './gateway.js';
export { SqliteResourceStore } from './store.js';
export { FacilitatorGateway } from './gateway.js';
export class ConfigReader {
  private cached: TreasuryConfig | null = null;
  constructor(
    readonly read: () => Promise<TreasuryConfig>,
    readonly now = () => Date.now(),
  ) {}
  async get(force = false) {
    if (!force && this.cached) {
      try {
        paymentOptions(this.cached, this.now());
        return this.cached;
      } catch {
        /* Expired snapshots never renew on failure. */
      }
    }
    const config = await this.read();
    paymentOptions(config, this.now());
    this.cached = config;
    return config;
  }
}
export function exportPaymentConfiguration(
  config: TreasuryConfig,
  facilitatorUrl: string,
  now: number,
) {
  return {
    revision: config.revision.toString(),
    generatedAt: now,
    facilitatorUrl,
    accepts: paymentOptions(config, now),
    notice:
      'Snapshot only. Third-party endpoints must refresh configuration themselves.',
  };
}
function treasuryReport(c: TreasuryConfig) {
  return {
    schema: 'reactive402.treasury-report.v1',
    revision: c.revision.toString(),
    preferredChainId: c.preferredChainId,
    grossAtomic: c.gross.toString(),
    spreadAtomic: '50000',
    netAtomic: (c.gross - 50000n).toString(),
    paused: c.paused,
    chains: c.chains.map((x) => ({
      chainId: x.chainId,
      readiness: x.readiness,
      accepting: x.acceptedForPayments,
      sweeping: x.enabledForSweep,
    })),
  };
}
export function createMerchantApp(options: {
  config: ConfigReader;
  facilitator: RecoverableFacilitatorClient;
  store: ResourceStore;
  facilitatorUrl: string;
}) {
  const { config, facilitator, store } = options;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '24kb' }));
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  app.get('/health', (_req, res) => {
    res.json({ status: 'running' });
  });
  app.get('/ready', async (_req, res) => {
    try {
      await config.get();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });
  app.get('/accepts', async (_req, res) => {
    res.json(
      exportPaymentConfiguration(
        await config.get(),
        options.facilitatorUrl,
        config.now(),
      ),
    );
  });
  app.get('/report', async (req, res, next) => {
    let payload: PaymentPayload | undefined;
    const header = req.get('payment-signature');
    if (header) {
      if (header.length > 24000) {
        res.status(400).json({ error: 'payment_header_too_large' });
        return;
      }
      try {
        payload = decodePaymentSignatureHeader(header);
      } catch {
        res.status(400).json({ error: 'invalid_payment_header' });
        return;
      }
    }
    const key = payload ? responseKey(payload) : null;
    const cached = key ? store.get(key) : null;
    if (cached) {
      if (cached.settled) {
        res.type('json').send(cached.body);
        return;
      }
      const state = await facilitator.lookup(
        cached.payload,
        cached.requirements,
      );
      const result =
        state.result ??
        (state.pending
          ? await facilitator.settle(cached.payload, cached.requirements)
          : null);
      if (result?.success) {
        store.settled(key!);
        res.set('PAYMENT-RESPONSE', encodePaymentResponseHeader(result));
        res.type('json').send(cached.body);
        return;
      }
      if (state.pending) {
        res.status(409).json({
          error: 'settlement_pending',
          retry:
            'Retry the identical authorization to recover the original transaction.',
        });
        return;
      }
    }
    const c = await config.get(Boolean(payload));
    const exported = exportPaymentConfiguration(
      c,
      options.facilitatorUrl,
      config.now(),
    );
    if (!exported.accepts.length) {
      res.status(503).json({ error: 'no_ready_payment_routes' });
      return;
    }
    const body = JSON.stringify(treasuryReport(c));
    const server = new x402ResourceServer(facilitator);
    for (const route of exported.accepts)
      server.register(route.network, new ExactEvmScheme());
    server.onBeforeSettle(async () => {
      const latest = await config.get(true);
      if (latest.revision !== c.revision)
        return {
          abort: true,
          reason: 'configuration_changed_retry_for_fresh_requirements',
        };
    });
    server.onAfterSettle(async () => {
      if (key) store.settled(key);
    });
    await server.initialize();
    const middleware = paymentMiddleware(
      {
        'GET /report': {
          accepts: exported.accepts.map((r) => ({
            scheme: r.scheme,
            network: r.network,
            payTo: r.payTo,
            price: { asset: r.asset, amount: r.amount, extra: r.extra },
            maxTimeoutSeconds: r.maxTimeoutSeconds,
            extra: r.extra,
          })),
          description: 'Exact treasury policy report',
          mimeType: 'application/json',
        },
      },
      server,
      undefined,
      undefined,
      false,
    );
    if (payload && key) {
      const requirements = exported.accepts.find(
        (r) => r.network === payload.accepted.network,
      );
      if (requirements)
        store.prepare(key, body, payload, requirements as PaymentRequirements);
    }
    await middleware(req, res, () => {
      res.type('json').send(cached?.body ?? body);
    });
    if (!res.headersSent && !res.writableEnded) next();
  });
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    res.status(503).json({ error: 'configuration_or_payment_unavailable' });
  };
  app.use(errors);
  return app;
}
