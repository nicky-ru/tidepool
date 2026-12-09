import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Express, Request, Response } from 'express';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  derivedPooledMerchant,
  type PooledAcceptance,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { pooledFacilitatorCredential } from '@reactive402/shared/testnet-server';
import {
  getAddress,
  isHash,
  verifyMessage,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  AgentActions,
  AgentActionError,
  type AgentAction,
  type AgentPlan,
  type AgentRequest,
} from './agent-actions.js';
import {
  setupOrderMessage,
  setupQuoteId,
  type SetupQuote,
} from './agent-checkout.js';
import {
  FacilitatorGateway,
  type RecoverableFacilitatorClient,
} from './gateway.js';
import type { AgentPreferenceStore } from './agent-preferences.js';
import type { AgentSetupStore, StoredJob } from './agent-store.js';
import type { EndpointStore } from './pooled-endpoints.js';

class CheckoutError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
function handle(run: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await run(req, res);
    } catch (error) {
      if (error instanceof CheckoutError || error instanceof AgentActionError)
        res.status(error.status).json({ error: error.message });
      else res.status(503).json({ error: 'setup_service_unavailable' });
    }
  };
}

interface SetupDependencies {
  deploymentId: Hex;
  store: AgentSetupStore;
  actions: Pick<AgentActions, 'prepare' | 'next' | 'confirm'> & {
    status?: (plan: AgentPlan) => Promise<unknown>;
  };
  fee: () => Promise<PaymentRequirements>;
  gateway: RecoverableFacilitatorClient;
  now?: () => number;
  publicCheckoutUrl?: string;
}

export function mountSetupRoutes(
  app: Express,
  dependencies: SetupDependencies,
) {
  const { store, actions, deploymentId, fee, gateway } = dependencies;
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));
  async function load(id: unknown): Promise<StoredJob> {
    if (typeof id !== 'string' || !isHash(id))
      throw new CheckoutError(404, 'unknown_setup');
    const row = await store.loadJob(id, deploymentId);
    if (!row) throw new CheckoutError(404, 'unknown_setup');
    return row;
  }
  app.post(
    '/treasury-setups/preview',
    handle(async (req, res) => {
      const plan = await actions.prepare(req.body as AgentRequest);
      const fields = {
        deploymentId,
        request: plan.request,
        salt: ('0x' + randomBytes(32).toString('hex')) as Hex,
        expiresAt: now() + 300,
        fee: await fee(),
      };
      const quote: SetupQuote = { ...fields, id: setupQuoteId(fields, plan) };
      await store.createJob({
        id: quote.id,
        deploymentId,
        quote: JSON.stringify(quote),
        plan: JSON.stringify(plan),
        token: randomBytes(32).toString('hex'),
      });
      res.json({ quote, plan });
    }),
  );

  app.post(
    '/treasury-setups',
    handle(async (req, res) => {
      const id = req.body?.quoteId;
      let row = await load(id);
      const quote = JSON.parse(row.quote) as SetupQuote;
      const requirements = quote.fee;
      const header = req.get('PAYMENT-SIGNATURE');
      if (!header) {
        if (now() >= quote.expiresAt)
          throw new CheckoutError(409, 'quote_expired');
        const resourceUrl =
          dependencies.publicCheckoutUrl ??
          new URL(req.originalUrl, req.protocol + '://' + req.get('host')).href;
        const challenge = {
          x402Version: 2,
          resource: {
            url: resourceUrl,
            description: 'Tidepool treasury setup',
            mimeType: 'application/json',
          },
          accepts: [requirements],
        };
        res
          .set('PAYMENT-REQUIRED', encodePaymentRequiredHeader(challenge))
          .status(402)
          .json(challenge);
        return;
      }
      let payload: PaymentPayload;
      try {
        if (header.length > 24000) throw new Error();
        payload = decodePaymentSignatureHeader(header);
      } catch {
        throw new CheckoutError(400, 'invalid_payment_header');
      }
      const auth = payload?.payload?.authorization as
        { nonce?: Hex; from?: string; to?: string; value?: string } | undefined;
      const signature = payload?.payload?.signature;
      if (
        payload.x402Version !== 2 ||
        !isDeepStrictEqual(payload.accepted, requirements) ||
        !auth ||
        typeof auth.from !== 'string' ||
        auth.from.toLowerCase() !== quote.request.owner.toLowerCase() ||
        typeof auth.to !== 'string' ||
        auth.to.toLowerCase() !== requirements.payTo.toLowerCase() ||
        auth.value !== requirements.amount ||
        !auth.nonce ||
        !isHash(auth.nonce) ||
        typeof signature !== 'string' ||
        !/^0x[0-9a-fA-F]{130}$/.test(signature)
      )
        throw new CheckoutError(400, 'payment_quote_mismatch');
      const order = req.body.orderSignature;
      if (
        typeof order !== 'string' ||
        !/^0x[0-9a-fA-F]{130}$/.test(order) ||
        !(await verifyMessage({
          address: quote.request.owner,
          message: setupOrderMessage(
            quote.id,
            requirements.network,
            requirements.asset,
            auth.nonce,
          ),
          signature: order as Hex,
        }).catch(() => false))
      )
        throw new CheckoutError(403, 'invalid_setup_order_signature');
      const key = [
        requirements.network,
        requirements.asset,
        auth.from,
        auth.nonce,
      ]
        .join(':')
        .toLowerCase();
      if (!row.payment_key) {
        if (now() >= quote.expiresAt)
          throw new CheckoutError(409, 'quote_expired');
        const checked = await gateway.verify(payload, requirements);
        if (checked.isValid) {
          await store.bindPayment(id, key, signature);
        } else if (!(await load(id)).payment_key) {
          // A concurrent identical checkout may have consumed the USDC nonce
          // between reading the quote and verifying. Recover its record below.
          throw new CheckoutError(402, 'invalid_payment_authorization');
        }
      }
      row = await load(id);
      if (row.payment_key !== key || row.payment_signature !== signature)
        throw new CheckoutError(409, 'payment_already_bound');
      let receipt = row.receipt
        ? (JSON.parse(row.receipt) as SettleResponse)
        : null;
      if (!receipt) {
        const status = await gateway.lookup(payload, requirements);
        if (!status.result && !status.pending && now() >= quote.expiresAt)
          throw new CheckoutError(409, 'quote_expired');
        receipt =
          status.result ?? (await gateway.settle(payload, requirements));
        if (
          !receipt?.success ||
          receipt.network !== requirements.network ||
          !isHash(receipt.transaction) ||
          (receipt.payer &&
            receipt.payer.toLowerCase() !== quote.request.owner.toLowerCase())
        )
          throw new CheckoutError(
            409,
            'payment_unconfirmed_retry_identical_authorization',
          );
        await store.saveReceipt(id, JSON.stringify(receipt));
      }
      res
        .set('PAYMENT-RESPONSE', encodePaymentResponseHeader(receipt))
        .json({ jobId: id, accessToken: row.token, receipt });
    }),
  );

  async function requireJob(req: Request) {
    const row = await load(req.params.id);
    const provided = Buffer.from(req.get('authorization') ?? '');
    const expected = Buffer.from('Bearer ' + row.token);
    if (
      !row.receipt ||
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    )
      throw new CheckoutError(403, 'invalid_job_credential');
    return row;
  }
  async function progress(id: string) {
    for (;;) {
      const row = await load(id);
      const quote = JSON.parse(row.quote) as SetupQuote;
      const plan = JSON.parse(row.plan) as AgentPlan;
      if (row.action)
        return {
          jobId: id,
          quote,
          plan,
          action: JSON.parse(row.action) as AgentAction,
          status: await actions.status?.(plan),
        };
      const action = await actions.next(plan);
      if (await store.setActionIfEmpty(id, row.version, JSON.stringify(action)))
        return {
          jobId: id,
          quote,
          plan,
          action,
          status: await actions.status?.(plan),
        };
    }
  }
  app.get(
    '/treasury-setups/:id',
    handle(async (req, res) => {
      await requireJob(req);
      res.json(await progress(String(req.params.id)));
    }),
  );
  app.post(
    '/treasury-setups/:id/steps/:stepId',
    handle(async (req, res) => {
      const row = await requireJob(req),
        id = String(req.params.id),
        step = String(req.params.stepId);
      const hash = req.body?.hash,
        signature = req.body?.signature;
      if (
        (typeof hash === 'string' && isHash(hash)) ===
          (typeof signature === 'string' &&
            /^0x[0-9a-fA-F]{130}$/.test(signature)) ||
        (hash !== undefined && signature !== undefined)
      )
        throw new CheckoutError(400, 'invalid_step_evidence');
      const evidence = String(hash ?? signature).toLowerCase();
      const old = await store.getStepEvidence(id, step);
      if (old) {
        if (old !== evidence)
          throw new CheckoutError(409, 'step_evidence_conflict');
        res.json(await progress(id));
        return;
      }
      const action = row.action
        ? (JSON.parse(row.action) as AgentAction)
        : null;
      if (!action || action.kind === 'complete' || action.step !== step)
        throw new CheckoutError(409, 'unexpected_step');
      if ((action.kind === 'transaction') !== (hash !== undefined))
        throw new CheckoutError(400, 'wrong_evidence_kind');
      const chainReceipt =
        action.kind === 'transaction'
          ? [deploymentId, action.chainId, evidence].join(':')
          : null;
      const updated = await actions.confirm(
        JSON.parse(row.plan) as AgentPlan,
        action,
        req.body,
      );
      const outcome = await store.commitStep({
        jobId: id,
        step,
        evidence,
        chainReceipt,
        updatedPlan: JSON.stringify(updated),
        expectedVersion: row.version,
      });
      if (outcome === 'conflict_evidence')
        throw new CheckoutError(409, 'step_evidence_conflict');
      if (outcome === 'receipt_already_claimed')
        throw new CheckoutError(409, 'receipt_already_claimed');
      if (outcome === 'job_changed')
        throw new CheckoutError(409, 'job_changed');
      res.json(await progress(id));
    }),
  );
}

export interface AgentApiOptions {
  deployment: PooledDeployment;
  clients: ReadonlyMap<number, PublicClient>;
  setupStore: AgentSetupStore;
  preferenceStore: AgentPreferenceStore;
  endpointStore?: EndpointStore;
  facilitatorUrl: string;
  dynamicKey: string | undefined;
  acceptance: PooledAcceptance;
}

export function mountAgentApi(app: Express, options: AgentApiOptions) {
  const {
    deployment,
    clients,
    setupStore,
    preferenceStore,
    endpointStore,
    facilitatorUrl,
    dynamicKey,
    acceptance,
  } = options;
  const owner = process.env.AGENT_SERVICE_OWNER;
  if (!owner || !dynamicKey) {
    app.use('/treasury-setups', (_req, res) => {
      res.status(503).json({ error: 'setup_service_unconfigured' });
    });
    return;
  }
  const merchant = derivedPooledMerchant(
    deployment.deploymentId,
    getAddress(owner),
  );
  const network =
    deployment.release === 'local-v02-001' ? 'eip155:31337' : 'eip155:84532';
  mountSetupRoutes(app, {
    deploymentId: deployment.deploymentId,
    store: setupStore,
    actions: new AgentActions(
      deployment,
      clients,
      preferenceStore,
      endpointStore,
      acceptance,
    ),
    gateway: new FacilitatorGateway(
      facilitatorUrl,
      pooledFacilitatorCredential(
        dynamicKey,
        deployment.deploymentId,
        merchant.merchantId,
      ),
    ),
    ...(process.env.AGENT_PUBLIC_BASE_URL
      ? {
          publicCheckoutUrl: new URL(
            'treasury-setups',
            process.env.AGENT_PUBLIC_BASE_URL.replace(/\/?$/, '/'),
          ).href,
        }
      : {}),
    fee: async () => {
      const route = (await acceptance.read(merchant.merchantId)).accepts.find(
        (r) => r.network === network,
      );
      if (!route || route.amount !== '10000')
        throw new CheckoutError(503, 'setup_fee_route_unavailable');
      return {
        ...route,
        extra: { ...route.extra, endpointId: 'treasury-setup' },
      };
    },
  });
}
