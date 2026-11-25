import { readFile } from 'node:fs/promises';
import {
  acceptanceRevisionJournal,
  PooledAcceptance,
  pooledServiceEnvironment,
} from '@reactive402/shared/pooled';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { TreasuryAdapter } from '@reactive402/shared';
import { loadTestnetTreasury } from '@reactive402/shared/testnet-server';
import {
  createFacilitatorApp,
  FacilitatorEngine,
  SqliteCoordinationStore,
  makeViemNetworkSigner,
} from './index.js';
async function signerSource() {
  if (
    process.env.TESTNET_RELEASE &&
    process.env.ALLOW_TESTNET_SERVICE !== 'yes'
  )
    throw new Error(
      'Set ALLOW_TESTNET_SERVICE=yes to enable testnet sponsorship',
    );
  const testnet = await loadTestnetTreasury();
  if (testnet) {
    return {
      readConfig: testnet.adapter.readConfiguration,
      chains: testnet.chains,
      rpcUrls: testnet.rpcUrls,
    };
  }
  const modulePath = process.env.TREASURY_ADAPTER_MODULE;
  if (!modulePath)
    throw new Error('Set TESTNET_RELEASE or TREASURY_ADAPTER_MODULE');
  const imported = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    adapter: TreasuryAdapter;
  };
  if (!imported.adapter?.read)
    throw new Error('Invalid TreasuryAdapter module');
  const readConfig = async () => (await imported.adapter.read()).config;
  const urls = JSON.parse(process.env.RPC_URLS_JSON ?? '{}') as Record<
    string,
    string
  >;
  return {
    readConfig,
    chains: (await readConfig()).chains,
    rpcUrls: new Map(
      Object.entries(urls).map(([id, url]) => [Number(id), url]),
    ),
  };
}

const store = new SqliteCoordinationStore(
  process.env.COORDINATION_DB ?? 'facilitator.sqlite',
);
const app = process.env.POOLED_DEPLOYMENT ? await pooled() : await legacy();

function sponsor(chainId: number) {
  const key = process.env[`SPONSOR_PRIVATE_KEY_${chainId}`];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error(`Missing disposable sponsor for chain ${chainId}`);
  return privateKeyToAccount(key as Hex);
}

async function pooled() {
  const { deployment, clients, keys, dynamicKey, loadEndpoint } =
    await pooledServiceEnvironment(process.env, (path) =>
      readFile(path, 'utf8'),
    );
  if (
    deployment.release === 'pooled-testnet-002' &&
    process.env.ALLOW_TESTNET_SERVICE !== 'yes'
  )
    throw new Error(
      'Set ALLOW_TESTNET_SERVICE=yes to enable testnet sponsorship',
    );
  const acceptance = new PooledAcceptance(
    deployment,
    clients,
    loadEndpoint,
    acceptanceRevisionJournal(store.db),
  );
  const networks = deployment.routes.map(({ chainId }) =>
    makeViemNetworkSigner(
      chainId,
      sponsor(chainId),
      clients.get(chainId)!,
      store,
    ),
  );
  return createFacilitatorApp(
    new FacilitatorEngine(
      store,
      async () => {
        throw new Error('Use a merchant scope');
      },
      networks,
      Date.now,
      {
        deploymentId: deployment.deploymentId,
        routes: async (id) => (await acceptance.read(id)).accepts,
      },
    ),
    keys,
    dynamicKey,
  );
}

async function legacy() {
  const apiKey = process.env.FACILITATOR_API_KEY ?? '';
  const { readConfig, chains, rpcUrls } = await signerSource();
  const networks = chains.map((c) => {
    const rpc = rpcUrls.get(c.chainId);
    if (!rpc) throw new Error(`Missing RPC for chain ${c.chainId}`);
    if (
      !['127.0.0.1', 'localhost'].includes(new URL(rpc).hostname) &&
      process.env.ALLOW_TESTNET_SERVICE !== 'yes'
    )
      throw new Error(
        'Public RPC signer requires explicit later local live enablement',
      );
    const chain = defineChain({
      id: c.chainId,
      name: c.name,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    });
    return makeViemNetworkSigner(
      c.chainId,
      sponsor(c.chainId),
      createPublicClient({
        chain,
        transport: http(rpc, { timeout: 10000, retryCount: 0 }),
      }),
      store,
    );
  });
  const engine = new FacilitatorEngine(store, readConfig, networks);
  return createFacilitatorApp(engine, apiKey);
}
const server = app.listen(Number(process.env.PORT ?? 3002), '127.0.0.1', () =>
  console.log('Facilitator listening on loopback'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      store.close();
    });
  });
