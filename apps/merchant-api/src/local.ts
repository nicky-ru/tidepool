import express from 'express';
import { mountAgentApi } from './agent-api.js';
import { mountAgentDiscovery } from './agent-discovery.js';
import { FileAgentPreferenceStore } from './agent-preferences.js';
import { SqliteAgentSetupStore } from './agent-store.js';
import { readFile } from 'node:fs/promises';
import {
  acceptanceRevisionJournal,
  PooledAcceptance,
  pooledServiceEnvironment,
} from '@reactive402/shared/pooled';
import { pooledMerchantApp } from './pooled-payments.js';
import { FileEndpointStore, mountPooledEndpoints } from './pooled-endpoints.js';
import { SqliteResourceStore } from './index.js';
import { mountV1Api } from './v1-onboard.js';
const { deployment, clients, keys, dynamicKey, loadEndpoint } =
  await pooledServiceEnvironment(process.env, (path) => readFile(path, 'utf8'));
const facilitatorUrl = process.env.FACILITATOR_URL ?? 'http://127.0.0.1:3002';
const store = new SqliteResourceStore(
  process.env.RESOURCE_DB ?? 'merchant.sqlite',
);
const acceptance = new PooledAcceptance(
  deployment,
  clients,
  loadEndpoint,
  acceptanceRevisionJournal(store.db),
);
const app = pooledMerchantApp({
  acceptance,
  deployment,
  keys,
  dynamicKey,
  store,
  facilitatorUrl,
});
const agent = express();
mountAgentDiscovery(agent, deployment, clients);
const endpointDir = process.env.POOLED_ENDPOINT_DIRECTORY;
const endpointStore = endpointDir ? new FileEndpointStore(endpointDir) : null;
const setupStore = new SqliteAgentSetupStore(store.db);
if (endpointStore) {
  mountAgentApi(agent, {
    deployment,
    clients,
    setupStore,
    preferenceStore: new FileAgentPreferenceStore(endpointDir!),
    endpointStore,
    facilitatorUrl,
    dynamicKey,
    acceptance,
  });
} else {
  agent.use('/treasury-setups', (_req, res) => {
    res.status(503).json({ error: 'setup_service_unconfigured' });
  });
}
app.use('/api/v02', agent);
mountV1Api(app, {
  deployment,
  clients,
  acceptance,
  endpointStore,
  onboardStore: setupStore,
  facilitatorUrl,
  dynamicKey,
});
const closeEndpoints = mountPooledEndpoints(
  app,
  acceptance,
  endpointStore ?? endpointDir!,
);
const server = app.listen(Number(process.env.PORT ?? 3001), '127.0.0.1', () =>
  console.log('Merchant API listening on loopback'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      closeEndpoints();
      endpointStore?.close();
      store.close();
    });
  });
