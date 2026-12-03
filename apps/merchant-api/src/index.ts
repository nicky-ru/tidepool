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
interface MerchantResourceScope {
  cacheScope: string;
  facilitator: RecoverableFacilitatorClient;
  read: () => Promise<{
    configuration: {
      revision: string;
      generatedAt: number;
      facilitatorUrl: string;
      accepts: PaymentRequirements[];
    };
    body: string;
  }>;
}

type MerchantAppOptions = {
  store: ResourceStore;
  facilitatorUrl: string;
} & (
  | {
      config: ConfigReader;
      facilitator: RecoverableFacilitatorClient;
    }
  | {
      merchants:
        | ReadonlyMap<string, MerchantResourceScope>
        | ((id: string) => MerchantResourceScope | null);
    }
);

export function createMerchantApp(options: MerchantAppOptions) {
  const { store } = options;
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
  const legacyScope: MerchantResourceScope | null =
    'config' in options
      ? {
          cacheScope: '',
          facilitator: options.facilitator,
          read: async () => {
            const c = await options.config.get(true);
            return {
              configuration: exportPaymentConfiguration(
                c,
                options.facilitatorUrl,
                options.config.now(),
              ),
              body: JSON.stringify(treasuryReport(c)),
            };
          },
        }
      : null;
  const prefix = legacyScope ? '' : '/merchants/:merchantId';
  function scopeFor(id: string | string[] | undefined) {
    return (
      legacyScope ??
      ('merchants' in options && typeof id === 'string'
        ? typeof options.merchants === 'function'
          ? options.merchants(id.toLowerCase())
          : (options.merchants.get(id.toLowerCase()) ?? null)
        : null)
    );
  }
  app.get(prefix + '/ready', async (req, res) => {
    const scope = scopeFor(req.params.merchantId);
    if (!scope) {
      res.status(404).json({ error: 'merchant_not_found' });
      return;
    }
    try {
      const { configuration } = await scope.read();
      const ready = configuration.accepts.length > 0;
      res.status(ready ? 200 : 503).json({ ready });
    } catch {
      res.status(503).json({ ready: false });
    }
  });
  app.get(prefix + '/accepts', async (req, res) => {
    const scope = scopeFor(req.params.merchantId);
    if (!scope) {
      res.status(404).json({ error: 'merchant_not_found' });
      return;
    }
    res.json((await scope.read()).configuration);
  });
  app.get(prefix + '/report', async (req, res, next) => {
    res.locals.reportStage = 'merchant lookup';
    const scope = scopeFor(req.params.merchantId);
    if (!scope) {
      res.status(404).json({ error: 'merchant_not_found' });
      return;
    }
    const { facilitator } = scope;
    res.locals.reportStage = 'payment header and cached receipt';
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
    const key = payload ? responseKey(payload, scope.cacheScope) : null;
    const cached = key ? await store.get(key) : null;
    if (cached) {
      if (cached.settled) {
        if (cached.receipt)
          res.set(
            'PAYMENT-RESPONSE',
            encodePaymentResponseHeader(cached.receipt),
          );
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
        await store.settled(key!, result);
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
    res.locals.reportStage = 'read payment configuration';
    const { configuration: exported, body } = await scope.read();
    if (!exported.accepts.length) {
      res.status(503).json({ error: 'no_ready_payment_routes' });
      return;
    }
    const server = new x402ResourceServer(facilitator);
    for (const route of exported.accepts)
      server.register(route.network, new ExactEvmScheme());
    server.onBeforeSettle(async () => {
      const { configuration: latest } = await scope.read();
      if (latest.revision !== exported.revision)
        return {
          abort: true,
          reason: 'configuration_changed_retry_for_fresh_requirements',
        };
    });
    server.onAfterSettle(async ({ result }) => {
      if (key) await store.settled(key, result);
    });
    res.locals.reportStage = 'initialize facilitator';
    await server.initialize();
    res.locals.reportStage = 'prepare payment';
    const middleware = paymentMiddleware(
      {
        ['GET ' + req.path]: {
          accepts: exported.accepts.map((r) => ({
            scheme: r.scheme,
            network: r.network,
            payTo: r.payTo,
            price: { asset: r.asset, amount: r.amount, extra: r.extra },
            maxTimeoutSeconds: r.maxTimeoutSeconds,
            extra: r.extra,
          })),
          description: 'Merchant treasury report',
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
        await store.prepare(
          key,
          body,
          payload,
          requirements as PaymentRequirements,
        );
    }
    res.locals.reportStage = 'verify and settle';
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
    if (process.env.LOG_PAYMENT_ERRORS === 'yes' && res.locals.reportStage) {
      const details = error instanceof Error ? error : undefined;
      const code = (details as NodeJS.ErrnoException | undefined)?.code;
      console.warn(
        `Merchant report failed at ${res.locals.reportStage} (${details?.name ?? 'unknown error'}${code ? ` ${code}` : ''})`,
      );
    }
    res.status(503).json({ error: 'configuration_or_payment_unavailable' });
  };
  app.use(errors);
  return app;
}
