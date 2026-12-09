import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/facilitator';
import type { FacilitatorEvmSigner } from '@x402/evm';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  Network,
} from '@x402/core/types';
import { paymentOptions, type TreasuryConfig } from '@reactive402/shared';
import {
  derivedPooledMerchant,
  isPositiveUint256,
  isValidEndpointId,
  type EndpointPricingPolicy,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { getAddress, type Hex } from 'viem';
import {
  authorization,
  paymentFingerprint,
  paymentIdentity,
  type CoordinationStore,
} from './store.js';

export interface ServiceEndpoint {
  merchantId: string;
  endpointId: string;
  amount: string;
  networks: readonly Network[];
}

export function pooledServiceEndpoints(
  deployment: Pick<PooledDeployment, 'deploymentId' | 'routes'>,
  owner: string | undefined,
): ServiceEndpoint[] | undefined {
  if (!owner) return undefined;
  const { merchantId } = derivedPooledMerchant(
    deployment.deploymentId,
    getAddress(owner),
  );
  const networks = deployment.routes.map(
    ({ chainId }) => `eip155:${chainId}` as Network,
  );
  const baseNet = networks[0];
  if (!baseNet) return undefined;
  return [
    {
      merchantId,
      endpointId: 'treasury-setup',
      amount: '10000',
      networks: [baseNet],
    },
    {
      merchantId,
      endpointId: 'v1-onboard',
      amount: '100000',
      networks,
    },
  ];
}
export interface NetworkSigner {
  network: Network;
  signer: (paymentKey: string) => FacilitatorEvmSigner;
  resume?: (paymentKey: string) => Promise<void>;
}

class RouteValidationError extends Error {}

const routeRejectionMessages = new Set([
  'Only bounded EIP-3009 authorizations are admitted',
  'Only EOA signatures are admitted',
  'Merchant identity mismatch',
  'Coordinator merchant binding mismatch',
  'Merchant endpoint document failed authorization',
  'Merchant endpoint revision replay or conflict',
]);

function isRouteValidationError(error: unknown): boolean {
  if (error instanceof RouteValidationError) return true;
  if (!(error instanceof Error)) return false;
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
  return routeRejectionMessages.has(error.message);
}

export class FacilitatorEngine {
  constructor(
    readonly store: CoordinationStore,
    readonly readConfig: () => Promise<TreasuryConfig>,
    readonly networks: NetworkSigner[],
    readonly now = () => Date.now(),
    readonly merchants?: {
      deploymentId: string;
      routes: (merchantId: Hex) => Promise<PaymentRequirements[]>;
      resolve?: (merchantId: Hex) => Promise<{
        accepts: PaymentRequirements[];
        pricing?: EndpointPricingPolicy | undefined;
      }>;
      setupService?: { merchantId: string; network: Network } | undefined;
      serviceEndpoints?: readonly ServiceEndpoint[] | undefined;
    },
  ) {}
  private async resolveMerchant(merchantId: Hex): Promise<{
    accepts: PaymentRequirements[];
    pricing?: EndpointPricingPolicy | undefined;
  }> {
    if (this.merchants!.resolve) {
      return this.merchants!.resolve(merchantId);
    }
    return {
      accepts: await this.merchants!.routes(merchantId),
      pricing: undefined,
    };
  }
  private isServiceEndpointAdmitted(
    merchantId: Hex,
    endpoint: string,
    network: Network,
    amount: string,
  ): boolean {
    const entries: ServiceEndpoint[] = [
      ...(this.merchants?.serviceEndpoints ?? []),
    ];
    if (this.merchants?.setupService) {
      entries.push({
        merchantId: this.merchants.setupService.merchantId,
        endpointId: 'treasury-setup',
        amount: '10000',
        networks: [this.merchants.setupService.network],
      });
    }
    return entries.some(
      (entry) =>
        entry.merchantId.toLowerCase() === merchantId.toLowerCase() &&
        entry.endpointId === endpoint &&
        entry.networks.includes(network) &&
        entry.amount === amount,
    );
  }
  private sdk(network: Network, key: string) {
    const entry = this.networks.find((n) => n.network === network);
    if (!entry) throw new RouteValidationError('Network not admitted');
    const signer = entry.signer(key);
    const sdk = new x402Facilitator().register(
      network,
      new ExactEvmScheme(signer, {
        eip6492AllowedFactories: [],
        simulateInSettle: true,
        pendingSettlementStore: {
          get: async () =>
            (await this.store.transaction(key))?.hash ?? undefined,
          set: async (_signature, hash) => {
            if ((await this.store.transaction(key))?.hash !== hash)
              throw new Error('Untracked transaction');
          },
          delete: async () => {
            /* Signed raw transaction retained for crash recovery. */
          },
        },
      }),
    );
    return sdk;
  }
  async getSupported(merchantId?: Hex) {
    const sdk = new x402Facilitator();
    const options =
      this.merchants && merchantId
        ? (await this.resolveMerchant(merchantId)).accepts
        : null;
    for (const entry of this.networks.filter(
      (n) => !options || options.some((r) => r.network === n.network),
    ))
      sdk.register(
        entry.network,
        new ExactEvmScheme(entry.signer('read-only')),
      );
    return sdk.getSupported();
  }
  private checkScope(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    merchantId?: Hex,
  ) {
    if (Boolean(this.merchants) !== Boolean(merchantId))
      throw new RouteValidationError('Merchant scope required');
    if (!merchantId) return;
    const endpoint = requirements.extra?.endpointId;
    if (typeof endpoint !== 'string' || !isValidEndpointId(endpoint))
      throw new RouteValidationError('Endpoint scope mismatch');
    for (const option of [requirements, payload.accepted])
      if (
        option.extra?.merchantId !== merchantId ||
        option.extra?.deploymentId !== this.merchants!.deploymentId ||
        option.extra?.endpointId !== endpoint
      )
        throw new RouteValidationError('Merchant scope mismatch');
  }

  async lookup(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    merchantId?: Hex,
  ) {
    this.checkScope(payload, requirements, merchantId);
    const key = paymentIdentity(payload, requirements);
    await this.store.assertMatch(
      key,
      paymentFingerprint(payload, requirements),
    );
    return {
      result: await this.store.result(key),
      pending: (await this.store.transaction(key)) !== null,
    };
  }
  private async check(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    merchantId?: Hex,
  ) {
    this.checkScope(payload, requirements, merchantId);
    const auth = authorization(payload);
    if (
      payload.x402Version !== 2 ||
      requirements.scheme !== 'exact' ||
      !isPositiveUint256(requirements.amount) ||
      (merchantId &&
        (payload.accepted.scheme !== requirements.scheme ||
          payload.accepted.extra?.revision !== requirements.extra?.revision ||
          payload.accepted.extra?.name !== requirements.extra?.name ||
          payload.accepted.extra?.version !== requirements.extra?.version ||
          auth.value !== requirements.amount ||
          auth.to.toLowerCase() !== requirements.payTo.toLowerCase())) ||
      payload.accepted.network !== requirements.network ||
      payload.accepted.asset.toLowerCase() !==
        requirements.asset.toLowerCase() ||
      payload.accepted.amount !== requirements.amount ||
      payload.accepted.payTo.toLowerCase() !== requirements.payTo.toLowerCase()
    )
      throw new RouteValidationError('Route mismatch');

    if (!merchantId || !this.merchants) {
      const allowed = paymentOptions(await this.readConfig(), this.now());
      const route = allowed.find(
        (r) =>
          r.network === requirements.network &&
          r.asset.toLowerCase() === requirements.asset.toLowerCase() &&
          r.payTo.toLowerCase() === requirements.payTo.toLowerCase() &&
          r.amount === requirements.amount &&
          r.extra?.name === requirements.extra?.name &&
          r.extra?.version === requirements.extra?.version &&
          r.extra?.revision === requirements.extra?.revision,
      );
      if (!route)
        throw new RouteValidationError(
          'Route unavailable or configuration changed',
        );
      return paymentIdentity(payload, requirements);
    }

    const { accepts, pricing } = await this.resolveMerchant(merchantId);
    const allowDynamic = pricing?.allowDynamicPricing === true;
    const route = accepts.find(
      (r) =>
        r.network === requirements.network &&
        r.asset.toLowerCase() === requirements.asset.toLowerCase() &&
        r.payTo.toLowerCase() === requirements.payTo.toLowerCase() &&
        r.extra?.name === requirements.extra?.name &&
        r.extra?.version === requirements.extra?.version &&
        r.extra?.revision === requirements.extra?.revision &&
        (allowDynamic
          ? Number.isInteger(requirements.maxTimeoutSeconds) &&
            requirements.maxTimeoutSeconds >= 1 &&
            requirements.maxTimeoutSeconds <= r.maxTimeoutSeconds
          : r.maxTimeoutSeconds === requirements.maxTimeoutSeconds),
    );
    if (!route)
      throw new RouteValidationError(
        'Route unavailable or configuration changed',
      );

    const endpoint = requirements.extra!.endpointId as string;
    const isDefaultRoute =
      endpoint === route.extra?.endpointId &&
      requirements.amount === route.amount;
    const isServiceOverride = this.isServiceEndpointAdmitted(
      merchantId,
      endpoint,
      requirements.network,
      requirements.amount,
    );
    const isDynamicAdmitted =
      allowDynamic &&
      (!pricing.allowedEndpoints ||
        pricing.allowedEndpoints.includes(endpoint)) &&
      BigInt(requirements.amount) >= BigInt(pricing.minAmount ?? '1') &&
      (!pricing.maxAmount ||
        BigInt(requirements.amount) <= BigInt(pricing.maxAmount));

    if (!isDefaultRoute && !isServiceOverride && !isDynamicAdmitted)
      throw new RouteValidationError(
        'Route unavailable or configuration changed',
      );

    return paymentIdentity(payload, requirements);
  }
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    merchantId?: `0x${string}`,
  ) {
    try {
      const key = await this.check(payload, requirements, merchantId);
      return await this.sdk(requirements.network, key).verify(
        payload,
        requirements,
      );
    } catch (error) {
      if (isRouteValidationError(error)) {
        return { isValid: false, invalidReason: 'route_not_admitted' };
      }
      throw error;
    }
  }
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    merchantId?: `0x${string}`,
  ): Promise<SettleResponse> {
    this.checkScope(payload, requirements, merchantId);
    const key = paymentIdentity(payload, requirements);
    await this.store.assertMatch(
      key,
      paymentFingerprint(payload, requirements),
    );
    const done = await this.store.result(key);
    if (done) return done;
    // Existing signed transaction is recovered even after policy change: no new spend.
    const pending = await this.store.transaction(key);
    if (!pending) {
      await this.check(payload, requirements, merchantId);
      const valid = await this.sdk(requirements.network, key).verify(
        payload,
        requirements,
      );
      if (!valid.isValid)
        return {
          success: false,
          network: requirements.network,
          transaction: '',
          errorReason: valid.invalidReason ?? 'invalid_payment',
        };
      await this.store.admit(
        key,
        paymentFingerprint(payload, requirements),
        merchantId,
      );
    } else
      await this.networks
        .find((n) => n.network === requirements.network)
        ?.resume?.(key);
    const result = await this.sdk(requirements.network, key).settle(
      payload,
      requirements,
    );
    if (result.success) await this.store.complete(key, result);
    return result;
  }
}
