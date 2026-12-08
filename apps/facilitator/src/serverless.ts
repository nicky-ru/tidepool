import express, { type Express } from 'express';
import {
  derivedPooledMerchant,
  PooledAcceptance,
  pooledTestnetChains,
  pooledTestnetDeployment,
} from '@reactive402/shared/pooled';
import {
  createPublicClient,
  getAddress,
  http,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia, unichainSepolia } from 'viem/chains';
import {
  createFacilitatorApp,
  FacilitatorEngine,
  makeViemNetworkSigner,
} from './index.js';
import { PostgresCoordinationStore } from './pg-store.js';

function rpcUrlForChain(chainId: number): string {
  const chain = pooledTestnetChains.find((item) => item.id === chainId);
  if (!chain) throw new Error(`Unsupported chain ${chainId}`);
  const envUrl =
    chainId === baseSepolia.id
      ? process.env.BASE_SEPOLIA_RPC
      : chainId === unichainSepolia.id
        ? process.env.UNICHAIN_RPC
        : process.env.REACTIVE_RPC;
  const parsed = new URL(envUrl?.trim() || chain.rpcUrls.default.http[0]!);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Invalid RPC URL for chain ${chainId}`);
  }
  return parsed.href;
}

function buildHostedFacilitator(): Express {
  const dbUrl = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
  const dynamicKey = process.env.POOLED_PERMISSIONLESS_FACILITATOR_KEY;
  const sponsor84532 = process.env.SPONSOR_PRIVATE_KEY_84532;
  const sponsor1301 = process.env.SPONSOR_PRIVATE_KEY_1301;
  const configured =
    process.env.ALLOW_TESTNET_SERVICE === 'yes' &&
    Boolean(dbUrl) &&
    Boolean(dynamicKey && dynamicKey.length >= 24) &&
    Boolean(sponsor84532 && /^0x[0-9a-fA-F]{64}$/.test(sponsor84532)) &&
    Boolean(sponsor1301 && /^0x[0-9a-fA-F]{64}$/.test(sponsor1301));

  if (!configured) {
    const fallback = express();
    fallback.disable('x-powered-by');
    fallback.get('/facilitator/health', (_req, res) => {
      res.status(503).json({ status: 'unconfigured', ready: false });
    });
    fallback.use('/facilitator', (_req, res) => {
      res.status(503).json({ error: 'facilitator_unconfigured', ready: false });
    });
    return fallback;
  }

  const deployment = pooledTestnetDeployment;
  const store = new PostgresCoordinationStore(dbUrl!);
  const clients = new Map<number, PublicClient>(
    (pooledTestnetChains as readonly Chain[]).map((chain) => [
      chain.id,
      createPublicClient({
        chain,
        batch: { multicall: true },
        transport: http(rpcUrlForChain(chain.id), {
          timeout: 10_000,
          retryCount: 2,
          retryDelay: 250,
        }),
      }),
    ]),
  );
  const acceptance = new PooledAcceptance(
    deployment,
    clients,
    (merchantId) => store.loadEndpoint(merchantId),
    (scope, revision, digest) => store.recordRevision(scope, revision, digest),
  );
  const sponsors = new Map<number, Hex>([
    [84532, sponsor84532 as Hex],
    [1301, sponsor1301 as Hex],
  ]);
  const networks = deployment.routes.map(({ chainId }) =>
    makeViemNetworkSigner(
      chainId,
      privateKeyToAccount(sponsors.get(chainId)!),
      clients.get(chainId)!,
      store,
    ),
  );

  const inner = createFacilitatorApp(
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
              network: 'eip155:84532',
            }
          : undefined,
      },
    ),
    new Map(),
    dynamicKey,
  );

  const root = express();
  root.disable('x-powered-by');
  root.use('/facilitator', inner);
  return root;
}

const app = express();
app.disable('x-powered-by');
let ready: Promise<Express> | undefined;

app.use(async (req, res, next) => {
  const modulePath = process.env.HOSTED_FACILITATOR_MODULE;
  try {
    ready ??= modulePath
      ? import(modulePath).then(
          async (module: { createHostedApp: () => Promise<Express> }) => {
            if (typeof module.createHostedApp !== 'function')
              throw new Error('Missing hosted app factory');
            return module.createHostedApp();
          },
        )
      : Promise.resolve(buildHostedFacilitator());
    const handler = await ready;
    handler(req, res, next);
  } catch (error) {
    ready = undefined;
    console.error(
      'Hosted facilitator app initialization failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.status(503).json({ error: 'hosted_adapter_unavailable', ready: false });
  }
});

export default app;
