import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PooledDeployment } from '@reactive402/shared/pooled';
import type { Plugin } from 'vite';

const ports = new Map([
  [31337, 9545],
  [31338, 9546],
  [31339, 9547],
]);
const readMethods = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getTransactionReceipt',
]);

function json(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function loopback(input: string) {
  const url = new URL(input);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error('Expected local loopback URL');
  return url;
}

async function input(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json')
    throw new Error('Expected JSON');
  req.setEncoding('utf8');
  let result = '';
  for await (const part of req) {
    result += part as string;
    if (Buffer.byteLength(result) > 32_768)
      throw new Error('Request too large');
  }
  return result;
}

async function localRequest(req: IncomingMessage, res: ServerResponse) {
  const manifest = process.env.POOLED_DEPLOYMENT;
  if (!manifest) {
    json(res, 503, '{"error":"Local pooled deployment is not configured"}');
    return;
  }
  if (
    req.headers.origin &&
    req.headers.origin !== 'http://' + req.headers.host
  ) {
    json(res, 403, '{"error":"Use the application origin"}');
    return;
  }
  const path = req.url ?? '';
  const method = req.method;
  if (method === 'GET' && path === '/deployment') {
    const deployment = JSON.parse(
      await readFile(manifest, 'utf8'),
    ) as PooledDeployment;
    const {
      protocolVersion,
      release,
      deploymentId,
      operator,
      coordinator,
      pool,
      merchants,
      providers,
      correctiveParticipant,
      routes,
    } = deployment;
    json(
      res,
      200,
      JSON.stringify({
        protocolVersion,
        release,
        deploymentId,
        operator,
        coordinator: {
          chainId: coordinator.chainId,
          address: coordinator.address,
          mandates: coordinator.mandates,
          system: coordinator.system,
          startBlock: coordinator.startBlock,
        },
        pool: { poolId: pool.poolId, shareRegister: pool.shareRegister },
        merchants: merchants.map(({ merchantId, participantId, owner }) => ({
          merchantId,
          participantId,
          owner,
        })),
        providers,
        correctiveParticipant: {
          participantId: correctiveParticipant.participantId,
          owner: correctiveParticipant.owner,
        },
        routes: routes.map(
          ({
            chainId,
            startBlock,
            token,
            decimals,
            router,
            callbackProxy,
            poolVault,
            correctiveVault,
            merchantVaults,
          }) => ({
            chainId,
            startBlock,
            token,
            decimals,
            router,
            callbackProxy,
            poolVault,
            correctiveVault,
            merchantVaults: merchantVaults.map(({ merchantId, vault }) => ({
              merchantId,
              vault,
            })),
          }),
        ),
      }),
    );
    return;
  }

  const rpc = /^\/rpc\/(31337|31338|31339)$/.exec(path);
  const merchant =
    /^\/merchants\/0x[0-9a-fA-F]{64}\/(endpoint|accepts|ready)$/.exec(path);
  let upstream: URL | undefined;
  let body: string | undefined;
  if (rpc && method === 'POST') {
    const chainId = Number(rpc[1]);
    const configured = JSON.parse(process.env.RPC_URLS_JSON ?? '{}') as Record<
      string,
      string
    >;
    upstream = loopback(
      configured[chainId] ?? `http://127.0.0.1:${ports.get(chainId)}`,
    );
    body = await input(req);
    const call = JSON.parse(body) as { method?: string } | null;
    if (!call?.method || !readMethods.has(call.method)) {
      json(res, 400, '{"error":"Unsupported local read"}');
      return;
    }
  } else if (
    merchant &&
    (method === 'GET' || (method === 'PUT' && merchant[1] === 'endpoint'))
  ) {
    upstream = new URL(
      path,
      loopback(process.env.POOLED_MERCHANT_URL ?? 'http://127.0.0.1:3001'),
    );
    if (method === 'PUT') body = await input(req);
  } else if (
    (method === 'GET' && path === '/treasury') ||
    (method === 'POST' && /^\/treasury\/corrective\/(quote|submit)$/.test(path))
  ) {
    upstream = new URL(
      path,
      loopback(process.env.POOLED_TREASURY_URL ?? 'http://127.0.0.1:3003'),
    );
    if (method === 'POST') body = await input(req);
  }
  if (!upstream) {
    json(res, 404, '{"error":"Unknown local pooled route"}');
    return;
  }
  const response = await fetch(upstream, {
    method: method ?? 'GET',
    ...(body !== undefined
      ? { body, headers: { 'Content-Type': 'application/json' } }
      : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(9000),
  });
  json(res, response.status, await response.text());
}

export function pooledLocal(): Plugin {
  return {
    name: 'reactive402-pooled-local',
    configureServer(server) {
      server.middlewares.use('/api/v02', (req, res) => {
        void localRequest(req, res).catch(() => {
          if (!res.headersSent && !res.destroyed)
            json(
              res,
              503,
              '{"error":"Local deployment or service unavailable"}',
            );
        });
      });
    },
  };
}
