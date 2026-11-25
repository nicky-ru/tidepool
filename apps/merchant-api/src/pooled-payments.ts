import {
  type PooledAcceptance,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { createMerchantApp, FacilitatorGateway } from './index.js';
import type { ResourceStore } from './store.js';

export function pooledMerchantApp(options: {
  acceptance: PooledAcceptance;
  deployment: PooledDeployment;
  keys: ReadonlyMap<`0x${string}`, string>;
  store: ResourceStore;
  facilitatorUrl: string;
}) {
  const { acceptance, deployment, keys, store, facilitatorUrl } = options;
  return createMerchantApp({
    store,
    facilitatorUrl,
    merchants: new Map(
      deployment.merchants.map(({ merchantId }) => [
        merchantId.toLowerCase(),
        {
          cacheScope: [deployment.deploymentId, merchantId, 'report'].join(':'),
          facilitator: new FacilitatorGateway(
            facilitatorUrl,
            keys.get(merchantId)!,
          ),
          read: async () => {
            const { document, accepts, readiness } =
              await acceptance.read(merchantId);
            return {
              configuration: {
                deploymentId: deployment.deploymentId,
                merchantId,
                endpointId: document.endpointId,
                revision: document.revision,
                expiresAt: document.expiresAt,
                generatedAt: Date.now(),
                readiness,
                facilitatorUrl,
                accepts,
              },
              body: JSON.stringify({
                schema: 'reactive402.merchant-report.v2',
                deploymentId: deployment.deploymentId,
                merchantId,
                acceptanceRevision: document.revision,
                treasuryPreference: document.treasury ?? null,
                readiness,
              }),
            };
          },
        },
      ]),
    ),
  });
}
