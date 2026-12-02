import { pooledFacilitatorCredential } from '@reactive402/shared/testnet-server';
import {
  type PooledAcceptance,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { createMerchantApp, FacilitatorGateway } from './index.js';
import type { ResourceStore, SqliteResourceStore } from './store.js';

export function pooledMerchantApp(options: {
  acceptance: PooledAcceptance;
  deployment: PooledDeployment;
  keys: ReadonlyMap<`0x${string}`, string>;
  dynamicKey?: string | undefined;
  store: ResourceStore & Pick<SqliteResourceStore, 'paidReceipts'>;
  facilitatorUrl: string;
}) {
  const { acceptance, deployment, keys, dynamicKey, store, facilitatorUrl } =
    options;
  const app = createMerchantApp({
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
  const receipts = '/merchants/:merchantId/receipts';
  app.get<{ merchantId: string; chainId?: string; hash?: string }>(
    [receipts, receipts + '/:chainId/:hash'],
    (req, res) => {
      const merchantId = req.params.merchantId.toLowerCase() as `0x${string}`;
      if (
        !/^0x[0-9a-f]{64}$/.test(merchantId) ||
        (!keys.has(merchantId) && !dynamicKey)
      ) {
        res.status(404).json({ error: 'merchant_not_found' });
        return;
      }
      const { chainId, hash } = req.params;
      if (
        chainId &&
        (!/^[1-9]\d*$/.test(chainId) ||
          !Number.isSafeInteger(Number(chainId)) ||
          !/^0x[0-9a-fA-F]{64}$/.test(hash ?? ''))
      ) {
        res.status(400).json({ error: 'invalid_receipt_reference' });
        return;
      }
      try {
        res.json({
          deploymentId: deployment.deploymentId,
          merchantId,
          receipts: store.paidReceipts(
            deployment.deploymentId,
            merchantId,
            chainId && hash ? { chainId: Number(chainId), hash } : undefined,
          ),
        });
      } catch {
        res.status(503).json({ error: 'receipts_unavailable' });
      }
    },
  );
  return app;
}
