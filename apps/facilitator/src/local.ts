import { readFile } from 'node:fs/promises';
import {
  acceptanceRevisionJournal,
  derivedPooledMerchant,
  PooledAcceptance,
  pooledServiceEnvironment,
} from '@reactive402/shared/pooled';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createFacilitatorApp,
  FacilitatorEngine,
  SqliteCoordinationStore,
  makeViemNetworkSigner,
} from './index.js';

function sponsor(chainId: number) {
  const key = process.env[`SPONSOR_PRIVATE_KEY_${chainId}`];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error(`Missing disposable sponsor for chain ${chainId}`);
  return privateKeyToAccount(key as Hex);
}

const { deployment, clients, keys, dynamicKey, loadEndpoint } =
  await pooledServiceEnvironment(process.env, (path) => readFile(path, 'utf8'));
if (
  deployment.release === 'pooled-testnet-002' &&
  process.env.ALLOW_TESTNET_SERVICE !== 'yes'
)
  throw new Error(
    'Set ALLOW_TESTNET_SERVICE=yes to enable testnet sponsorship',
  );
const store = new SqliteCoordinationStore(
  process.env.COORDINATION_DB ?? 'facilitator.sqlite',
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
const app = createFacilitatorApp(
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
      setupService: process.env.AGENT_SERVICE_OWNER
        ? {
            merchantId: derivedPooledMerchant(
              deployment.deploymentId,
              getAddress(process.env.AGENT_SERVICE_OWNER),
            ).merchantId,
            network:
              deployment.release === 'pooled-testnet-002'
                ? 'eip155:84532'
                : 'eip155:31337',
          }
        : undefined,
    },
  ),
  keys,
  dynamicKey,
);
const server = app.listen(Number(process.env.PORT ?? 3002), '127.0.0.1', () =>
  console.log('Facilitator listening on loopback'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      store.close();
    });
  });
