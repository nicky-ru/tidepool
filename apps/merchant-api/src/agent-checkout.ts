import type { PaymentRequirements } from '@x402/core/types';
import { keccak256, stringToHex, type Hex } from 'viem';
import type { AgentPlan, AgentRequest } from './agent-actions.js';

export interface SetupQuote {
  id: Hex;
  salt: Hex;
  deploymentId: Hex;
  request: AgentRequest;
  expiresAt: number;
  fee: PaymentRequirements;
}

// Sort object keys recursively so independent clients can reconstruct the digest.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const fields = Object.entries(value).filter(
      ([, field]) => field !== undefined,
    );
    fields.sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return (
      '{' +
      fields
        .map(([key, field]) => JSON.stringify(key) + ':' + canonical(field))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

export function setupQuoteId(
  quote: Omit<SetupQuote, 'id'>,
  plan: AgentPlan,
): Hex {
  const { salt, deploymentId, request, expiresAt, fee } = quote;
  return keccak256(
    stringToHex(
      canonical([
        'Tidepool setup quote v1',
        salt,
        deploymentId,
        request,
        expiresAt,
        fee,
        plan,
      ]),
    ),
  );
}

export function setupOrderMessage(
  quoteId: Hex,
  network: string,
  asset: string,
  nonce: Hex,
) {
  return JSON.stringify([
    'Tidepool setup checkout v1',
    quoteId.toLowerCase(),
    network,
    asset.toLowerCase(),
    nonce.toLowerCase(),
  ]);
}
