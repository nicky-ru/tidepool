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
  authorization,
  paymentFingerprint,
  paymentIdentity,
  type CoordinationStore,
} from './store.js';
export interface NetworkSigner {
  network: Network;
  signer: (paymentKey: string) => FacilitatorEvmSigner;
  resume?: (paymentKey: string) => Promise<void>;
}
export class FacilitatorEngine {
  constructor(
    readonly store: CoordinationStore,
    readonly readConfig: () => Promise<TreasuryConfig>,
    readonly networks: NetworkSigner[],
    readonly now = () => Date.now(),
  ) {}
  private sdk(network: Network, key: string) {
    const entry = this.networks.find((n) => n.network === network);
    if (!entry) throw new Error('Network not admitted');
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
  async getSupported() {
    const sdk = new x402Facilitator();
    for (const entry of this.networks)
      sdk.register(
        entry.network,
        new ExactEvmScheme(entry.signer('read-only')),
      );
    return sdk.getSupported();
  }
  async lookup(payload: PaymentPayload, requirements: PaymentRequirements) {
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
  ) {
    authorization(payload);
    if (
      payload.x402Version !== 2 ||
      requirements.scheme !== 'exact' ||
      payload.accepted.network !== requirements.network ||
      payload.accepted.asset.toLowerCase() !==
        requirements.asset.toLowerCase() ||
      payload.accepted.amount !== requirements.amount ||
      payload.accepted.payTo.toLowerCase() !== requirements.payTo.toLowerCase()
    )
      throw new Error('Route mismatch');
    const c = await this.readConfig();
    const allowed = paymentOptions(c, this.now());
    const route = allowed.find(
      (r) =>
        r.network === requirements.network &&
        r.asset.toLowerCase() === requirements.asset.toLowerCase() &&
        r.payTo.toLowerCase() === requirements.payTo.toLowerCase() &&
        r.amount === requirements.amount &&
        r.extra.name === requirements.extra?.name &&
        r.extra.version === requirements.extra?.version,
    );
    if (!route || requirements.extra?.revision !== c.revision.toString())
      throw new Error('Route unavailable or configuration changed');
    return paymentIdentity(payload, requirements);
  }
  async verify(payload: PaymentPayload, requirements: PaymentRequirements) {
    try {
      const key = await this.check(payload, requirements);
      return await this.sdk(requirements.network, key).verify(
        payload,
        requirements,
      );
    } catch {
      return { isValid: false, invalidReason: 'route_not_admitted' };
    }
  }
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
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
      await this.check(payload, requirements);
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
      await this.store.admit(key, paymentFingerprint(payload, requirements));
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
