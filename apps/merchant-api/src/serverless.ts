import express, { type Express } from 'express';
import {
  PooledAcceptance,
  pooledTestnetChains,
  pooledTestnetDeployment,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  createPublicClient,
  http,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { baseSepolia, reactiveTestnet, unichainSepolia } from 'viem/chains';
import { mountAgentApi } from './agent-api.js';
import { mountAgentDiscovery } from './agent-discovery.js';
import { PostgresMerchantStore } from './pg-store.js';
import { pooledMerchantApp } from './pooled-payments.js';
import { mountV1Api } from './v1-onboard.js';

const readMethods = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_getBalance',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getTransactionReceipt',
]);

function rpcUrlForChain(chainId: number): string | undefined {
  const chain = pooledTestnetChains.find((item) => item.id === chainId);
  if (!chain) return undefined;
  const envUrl =
    chainId === baseSepolia.id
      ? process.env.BASE_SEPOLIA_RPC
      : chainId === unichainSepolia.id
        ? process.env.UNICHAIN_RPC
        : chainId === reactiveTestnet.id
          ? process.env.REACTIVE_RPC
          : undefined;
  const parsed = new URL(envUrl?.trim() || chain.rpcUrls.default.http[0]!);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Invalid RPC URL for chain ${chainId}`);
  }
  return parsed.href;
}

const rpcCacheMaxEntries = 500;
const rpcCacheTtls = new Map<string, number>([
  ['eth_chainId', 300_000],
  ['eth_blockNumber', 5_000],
  ['eth_getBlockByNumber', 5_000],
  ['eth_call', 5_000],
  ['eth_getBalance', 5_000],
  ['eth_getLogs', 5_000],
]);

interface JsonRpcCall {
  jsonrpc?: unknown;
  id?: unknown;
  method: string;
  params?: unknown;
}

function isReadRpcCall(value: unknown): value is JsonRpcCall {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { method?: unknown }).method === 'string' &&
    readMethods.has((value as { method: string }).method)
  );
}

function isCacheableRpcResponse(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !('error' in value && value.error !== undefined) &&
    'result' in value
  );
}

function withRpcId(
  cached: Record<string, unknown>,
  call: JsonRpcCall,
): Record<string, unknown> {
  if ('id' in call) return { ...cached, id: call.id };
  const copy = { ...cached };
  delete copy.id;
  return copy;
}

function isSameOriginHost(
  origin: string,
  forwardedOrHost: string | undefined,
): boolean {
  const expectedHost = forwardedOrHost?.split(',')[0]?.trim().toLowerCase();
  if (!expectedHost) return false;
  try {
    return new URL(origin).host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

export function buildHostedApp(): Express {
  const deployment = pooledTestnetDeployment;
  const dbUrl = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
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

  const root = express();
  root.disable('x-powered-by');
  root.set('trust proxy', 1);
  root.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const v02 = express.Router();
  v02.use(express.json({ limit: '64kb' }));
  const rpcCache = new Map<
    string,
    { value: Record<string, unknown>; expiresAt: number }
  >();

  function getCachedRpc(key: string): Record<string, unknown> | undefined {
    const entry = rpcCache.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      rpcCache.delete(key);
      return undefined;
    }
    rpcCache.delete(key);
    rpcCache.set(key, entry);
    return entry.value;
  }

  function setCachedRpc(
    key: string,
    value: Record<string, unknown>,
    ttlMs: number,
  ) {
    if (rpcCache.has(key)) rpcCache.delete(key);
    else if (rpcCache.size >= rpcCacheMaxEntries) {
      const oldest = rpcCache.keys().next().value;
      if (oldest !== undefined) rpcCache.delete(oldest);
    }
    rpcCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  v02.get('/health', (_req, res) => {
    res.json({
      status: 'running',
      release: deployment.release,
      database: Boolean(dbUrl),
    });
  });

  v02.get('/deployment', (_req, res) => {
    res.json({
      protocolVersion: deployment.protocolVersion,
      release: deployment.release,
      deploymentId: deployment.deploymentId,
      operator: deployment.operator,
      coordinator: {
        chainId: deployment.coordinator.chainId,
        address: deployment.coordinator.address,
        ...(deployment.coordinator.automator
          ? { automator: deployment.coordinator.automator }
          : {}),
        mandates: deployment.coordinator.mandates,
        system: deployment.coordinator.system,
        startBlock: deployment.coordinator.startBlock,
      },
      pool: {
        poolId: deployment.pool.poolId,
        shareRegister: deployment.pool.shareRegister,
      },
      merchants: [],
      providers: [],
      correctiveParticipant: {
        participantId: deployment.correctiveParticipant.participantId,
        owner: deployment.correctiveParticipant.owner,
      },
      routes: deployment.routes.map(
        ({
          chainId,
          startBlock,
          token,
          decimals,
          router,
          callbackProxy,
          poolVault,
          correctiveVault,
        }) => ({
          chainId,
          startBlock,
          token,
          decimals,
          router,
          callbackProxy,
          poolVault,
          correctiveVault,
          merchantVaults: [],
        }),
      ),
    });
  });

  v02.post('/rpc/:chainId', async (req, res) => {
    const origin = req.get('origin');
    if (
      origin !== undefined &&
      !isSameOriginHost(origin, req.get('x-forwarded-host') ?? req.get('host'))
    ) {
      res.status(403).json({ error: 'Use the application origin' });
      return;
    }

    const chainId = Number(req.params.chainId);
    const upstream = rpcUrlForChain(chainId);
    if (!upstream) {
      res.status(404).json({ error: 'Unsupported chain' });
      return;
    }

    const isBatch = Array.isArray(req.body);
    const calls: unknown[] = isBatch ? req.body : [req.body];
    if (
      calls.length === 0 ||
      calls.length > 50 ||
      !calls.every(isReadRpcCall)
    ) {
      res.status(400).json({ error: 'Unsupported RPC method' });
      return;
    }

    const results = new Array<Record<string, unknown>>(calls.length);
    const misses: {
      index: number;
      call: JsonRpcCall;
      key: string;
      ttl: number | undefined;
    }[] = [];

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const ttl = rpcCacheTtls.get(call.method);
      const key = `${chainId}:${call.method}:${JSON.stringify(call.params ?? [])}`;
      if (ttl !== undefined) {
        const cached = getCachedRpc(key);
        if (cached) {
          results[i] = withRpcId(cached, call);
          continue;
        }
      }
      misses.push({ index: i, call, key, ttl });
    }

    if (misses.length === 0) {
      res.status(200).json(isBatch ? results : results[0]);
      return;
    }

    try {
      const upstreamBody = isBatch
        ? JSON.stringify(misses.map((miss) => miss.call))
        : JSON.stringify(misses[0]!.call);
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: upstreamBody,
        redirect: 'error',
        signal: AbortSignal.timeout(9_000),
      });
      const text = await response.text();
      if (response.status !== 200) {
        res.status(response.status).type('application/json').send(text);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        res.status(response.status).type('application/json').send(text);
        return;
      }

      if (!isBatch) {
        const miss = misses[0]!;
        if (miss.ttl !== undefined && isCacheableRpcResponse(parsed)) {
          setCachedRpc(miss.key, parsed, miss.ttl);
        }
        res.status(200).type('application/json').send(text);
        return;
      }

      if (!Array.isArray(parsed)) {
        res
          .status(misses.length === calls.length ? 200 : 502)
          .type('application/json')
          .send(text);
        return;
      }

      const byId = new Map<unknown, Record<string, unknown>[]>();
      for (const item of parsed) {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const record = item as Record<string, unknown>;
          const queue = byId.get(record.id) ?? [];
          queue.push(record);
          byId.set(record.id, queue);
        }
      }

      for (let k = 0; k < misses.length; k++) {
        const miss = misses[k]!;
        const queue = byId.get(miss.call.id);
        const item = queue && queue.length > 0 ? queue.shift()! : parsed[k];
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          res.status(502).json({ error: 'rpc_unavailable' });
          return;
        }
        const record = item as Record<string, unknown>;
        if (miss.ttl !== undefined && isCacheableRpcResponse(record)) {
          setCachedRpc(miss.key, record, miss.ttl);
        }
        results[miss.index] = record;
      }

      res.status(200).json(results);
    } catch {
      res.status(503).json({ error: 'rpc_unavailable' });
    }
  });

  const agent = express();
  mountAgentDiscovery(agent, deployment, clients);

  if (dbUrl) {
    const store = new PostgresMerchantStore(dbUrl);
    const acceptance = new PooledAcceptance(
      deployment,
      clients,
      async (merchantId) => {
        const record = await store.load(merchantId);
        if (!record)
          throw Object.assign(new Error('Endpoint not found'), {
            code: 'ENOENT',
          });
        return record;
      },
      (scope, revision, digest) =>
        store.recordRevision(scope, revision, digest),
    );
    const endpointRoute = '/merchants/:merchantId/endpoint';
    const scope = (id: string) =>
      /^0x[0-9a-f]{64}$/.test(id.toLowerCase())
        ? (id.toLowerCase() as Hex)
        : undefined;

    v02.get(endpointRoute, async (req, res) => {
      const merchantId = scope(req.params.merchantId);
      if (!merchantId) {
        res.status(404).json({ error: 'merchant_not_found' });
        return;
      }
      try {
        res.json(await acceptance.load(merchantId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') res.json(null);
        else res.status(503).json({ error: 'endpoint_unavailable' });
      }
    });

    v02.put(endpointRoute, async (req, res) => {
      const merchantId = scope(req.params.merchantId);
      if (!merchantId) {
        res.status(404).json({ error: 'merchant_not_found' });
        return;
      }
      const record = req.body as SignedMerchantEndpoint | null | undefined;
      if (
        !record?.document ||
        typeof record.signature !== 'string' ||
        !/^0x[0-9a-fA-F]{130}$/.test(record.signature)
      ) {
        res.status(400).json({ error: 'invalid_endpoint_document' });
        return;
      }
      try {
        await acceptance.configuration(merchantId, record);
      } catch {
        res.status(400).json({ error: 'endpoint_authorization_failed' });
        return;
      }
      try {
        const result = await store.save(merchantId, record);
        if (result.status === 200) res.json(result.record);
        else res.status(409).json({ error: 'endpoint_revision_conflict' });
      } catch {
        res.status(503).json({ error: 'endpoint_write_unavailable' });
      }
    });

    const facilitatorBase =
      process.env.FACILITATOR_URL ?? 'http://127.0.0.1:3002';
    const facilitatorUrl = facilitatorBase.endsWith('/facilitator')
      ? facilitatorBase
      : new URL('/facilitator', facilitatorBase).href.replace(/\/$/, '');

    mountAgentApi(agent, {
      deployment,
      clients,
      setupStore: store,
      preferenceStore: store.preferenceStore(),
      endpointStore: store,
      facilitatorUrl,
      dynamicKey: process.env.POOLED_PERMISSIONLESS_FACILITATOR_KEY,
      acceptance,
    });
    v02.use(agent);

    v02.use(
      pooledMerchantApp({
        acceptance,
        deployment,
        keys: new Map(),
        dynamicKey: process.env.POOLED_PERMISSIONLESS_FACILITATOR_KEY,
        store,
        facilitatorUrl,
      }),
    );

    mountV1Api(root, {
      deployment,
      clients,
      acceptance,
      endpointStore: store,
      onboardStore: store,
      facilitatorUrl,
      dynamicKey: process.env.POOLED_PERMISSIONLESS_FACILITATOR_KEY,
      ...(process.env.AGENT_PUBLIC_BASE_URL
        ? {
            publicOnboardUrl: new URL(
              '/api/v1/onboard',
              process.env.AGENT_PUBLIC_BASE_URL,
            ).href,
          }
        : {}),
    });
  } else {
    agent.use('/treasury-setups', (_req, res) => {
      res.status(503).json({ error: 'database_not_configured', ready: false });
    });
    v02.use(agent);
    v02.use('/merchants', (_req, res) => {
      res.status(503).json({ error: 'database_not_configured', ready: false });
    });
    mountV1Api(root, { deployment, clients });
  }

  root.use('/api/v02', v02);
  return root;
}

const app = express();
app.disable('x-powered-by');
let ready: Promise<Express> | undefined;

app.use(async (req, res, next) => {
  const modulePath = process.env.HOSTED_MERCHANT_MODULE;
  try {
    ready ??= modulePath
      ? import(modulePath).then(
          async (module: { createHostedApp: () => Promise<Express> }) => {
            if (typeof module.createHostedApp !== 'function')
              throw new Error('Missing hosted app factory');
            return module.createHostedApp();
          },
        )
      : Promise.resolve(buildHostedApp());
    const handler = await ready;
    handler(req, res, next);
  } catch (error) {
    ready = undefined;
    console.error(
      'Hosted merchant app initialization failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.status(503).json({ error: 'hosted_adapter_unavailable', ready: false });
  }
});

export default app;
