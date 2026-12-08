import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
} from '@x402/core/server';
import { readLimitedText } from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
export interface RecoverableFacilitatorClient extends FacilitatorClient {
  lookup(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<{ result: SettleResponse | null; pending: boolean }>;
}
export class FacilitatorGateway implements RecoverableFacilitatorClient {
  readonly client: HTTPFacilitatorClient;
  constructor(
    readonly url: string,
    readonly apiKey: string,
  ) {
    this.client = new HTTPFacilitatorClient({
      url,
      timeoutMs: 35_000,
      createAuthHeaders: async () => ({
        verify: { authorization: `Bearer ${apiKey}` },
        settle: { authorization: `Bearer ${apiKey}` },
        supported: { authorization: `Bearer ${apiKey}` },
      }),
    });
  }
  verify(payload: PaymentPayload, requirements: PaymentRequirements) {
    return this.client.verify(payload, requirements);
  }
  settle(payload: PaymentPayload, requirements: PaymentRequirements) {
    return this.client.settle(payload, requirements);
  }
  getSupported() {
    return this.client.getSupported();
  }
  async lookup(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ) {
    const response = await fetch(`${this.url}/lookup`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ paymentPayload, paymentRequirements }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error('Facilitator status unavailable');
    return JSON.parse(await readLimitedText(response, 24 * 1024)) as {
      result: SettleResponse | null;
      pending: boolean;
    };
  }
}
