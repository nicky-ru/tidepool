import { readFile } from 'node:fs/promises';
import {
  acceptanceRevisionJournal,
  PooledAcceptance,
  pooledServiceEnvironment,
} from '@reactive402/shared/pooled';
import { pooledMerchantApp } from './pooled-payments.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TreasuryAdapter, TreasuryConfig } from '@reactive402/shared';
import { loadTestnetTreasury } from '@reactive402/shared/testnet-server';
import {
  createMerchantApp,
  ConfigReader,
  FacilitatorGateway,
  SqliteResourceStore,
} from './index.js';
async function configSource(): Promise<() => Promise<TreasuryConfig>> {
  const testnet = await loadTestnetTreasury();
  if (testnet) return testnet.adapter.readConfiguration;
  const modulePath = process.env.TREASURY_ADAPTER_MODULE;
  if (!modulePath)
    throw new Error('Set TESTNET_RELEASE or TREASURY_ADAPTER_MODULE');
  const imported = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    adapter: TreasuryAdapter;
  };
  if (!imported.adapter?.read)
    throw new Error('Invalid TreasuryAdapter module');
  return async () => (await imported.adapter.read()).config;
}
const facilitatorUrl = process.env.FACILITATOR_URL ?? 'http://127.0.0.1:3002';
const store = new SqliteResourceStore(
  process.env.RESOURCE_DB ?? 'merchant.sqlite',
);
const app = process.env.POOLED_DEPLOYMENT ? await pooled() : await legacy();

async function pooled() {
  const { deployment, clients, keys, loadEndpoint } =
    await pooledServiceEnvironment(process.env, (path) =>
      readFile(path, 'utf8'),
    );
  return pooledMerchantApp({
    acceptance: new PooledAcceptance(
      deployment,
      clients,
      loadEndpoint,
      acceptanceRevisionJournal(store.db),
    ),
    deployment,
    keys,
    store,
    facilitatorUrl,
  });
}

async function legacy() {
  const key = process.env.FACILITATOR_API_KEY;
  if (!key || key.length < 24)
    throw new Error('FACILITATOR_API_KEY is required');
  return createMerchantApp({
    config: new ConfigReader(await configSource()),
    facilitator: new FacilitatorGateway(facilitatorUrl, key),
    store,
    facilitatorUrl,
  });
}
const server = app.listen(Number(process.env.PORT ?? 3001), '127.0.0.1', () =>
  console.log('Merchant API listening on loopback'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      store.close();
    });
  });
