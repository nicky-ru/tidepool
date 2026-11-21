import { privateKeyToAccount } from 'viem/accounts';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import type { Hex } from 'viem';
/** Public deterministic local test key. Never funded or used by runtime configuration. */
const testBuyer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
export async function signedTestPayment(
  requirements: PaymentRequirements,
): Promise<PaymentPayload> {
  const signed = await new ExactEvmScheme(testBuyer).createPaymentPayload(
    2,
    requirements,
  );
  return { x402Version: 2, accepted: requirements, payload: signed.payload };
}
export const testSponsor = privateKeyToAccount(`0x${'22'.repeat(32)}`);
export const testHash = `0x${'ab'.repeat(32)}` as Hex;
