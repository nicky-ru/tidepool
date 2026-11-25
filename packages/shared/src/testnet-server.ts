import { createHmac } from 'node:crypto';

export function pooledFacilitatorCredential(
  secret: string,
  deploymentId: string,
  merchantId: string,
) {
  const digest = createHmac('sha256', secret)
    .update(`reactive402:pooled:${deploymentId}:${merchantId}`)
    .digest('hex');
  return `${merchantId}.${digest}`;
}
