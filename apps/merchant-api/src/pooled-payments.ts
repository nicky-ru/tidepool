import { pooledFacilitatorCredential } from '@reactive402/shared/testnet-server';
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
  dynamicKey?: string | undefined;
  store: ResourceStore;
  facilitatorUrl: string;
}) {
  const { acceptance, deployment, keys, dynamicKey, store, facilitatorUrl } =
    options;
  return createMerchantApp({
    store,
    facilitatorUrl,
    merchants: (id) => {
      if (!/^0x[0-9a-f]{64}$/.test(id)) return null;
      const merchantId = id as `0x${string}`;
      const key =
        keys.get(merchantId) ??
        (dynamicKey &&
          pooledFacilitatorCredential(
            dynamicKey,
            deployment.deploymentId,
            merchantId,
          ));
      if (!key) return null;
      return {
        cacheScope: [deployment.deploymentId, merchantId, 'report'].join(':'),
        facilitator: new FacilitatorGateway(facilitatorUrl, key),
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
      };
    },
  });
}
