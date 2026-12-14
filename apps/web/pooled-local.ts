import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PooledDeployment } from '@reactive402/shared/pooled';
import { baseSepolia, reactiveTestnet, unichainSepolia } from 'viem/chains';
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
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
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
    if (Buffer.byteLength(result) > 65_536)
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
  const deployment = JSON.parse(
    await readFile(manifest, 'utf8'),
  ) as PooledDeployment;
  const method = req.method;
  if (method === 'GET' && path === '/deployment') {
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
          ...(coordinator.automator && { automator: coordinator.automator }),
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

  const rpc = /^\/rpc\/([0-9]+)$/.exec(path);
  const merchant =
    /^\/merchants\/0x[0-9a-fA-F]{64}\/(endpoint|accepts|ready|report|receipts(?:\/[0-9]+\/0x[0-9a-fA-F]{64})?)$/.exec(
      path,
    );
  const headers = new Headers();
  let upstream: URL | undefined;
  let body: string | undefined;
  if (rpc && method === 'POST') {
    const chainId = Number(rpc[1]);
    const configured = JSON.parse(process.env.RPC_URLS_JSON ?? '{}') as Record<
      string,
      string
    >;
    if (deployment.release === 'local-v02-001' && ports.has(chainId)) {
      upstream = loopback(
        configured[chainId] ?? `http://127.0.0.1:${ports.get(chainId)}`,
      );
    } else if (deployment.release !== 'local-v02-001') {
      const testnet = [baseSepolia, unichainSepolia, reactiveTestnet].find(
        (chain) => chain.id === chainId,
      );
      const env =
        chainId === 84532
          ? process.env.BASE_SEPOLIA_RPC
          : chainId === 1301
            ? process.env.UNICHAIN_RPC
            : process.env.REACTIVE_RPC;
      if (testnet) {
        upstream = new URL(
          configured[chainId] ?? env ?? testnet.rpcUrls.default.http[0]!,
        );
        if (
          upstream.protocol !== 'https:' ||
          upstream.username ||
          upstream.password
        )
          throw new Error('Expected an HTTPS public testnet RPC');
      }
    }
    body = await input(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      json(res, 400, '{"error":"Unsupported local read"}');
      return;
    }
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    if (
      calls.length === 0 ||
      calls.length > 50 ||
      !calls.every(
        (item) =>
          typeof item === 'object' &&
          item !== null &&
          !Array.isArray(item) &&
          typeof (item as { method?: unknown }).method === 'string' &&
          readMethods.has((item as { method: string }).method),
      )
    ) {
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
    if (merchant[1] === 'report') {
      const payment = req.headers['payment-signature'];
      if (typeof payment === 'string')
        headers.set('payment-signature', payment);
    }
  }
  if (!upstream) {
    json(res, 404, '{"error":"Unknown local pooled route"}');
    return;
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(upstream, {
    method: method ?? 'GET',
    ...(body !== undefined ? { body } : {}),
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(merchant?.[1] === 'report' ? 60_000 : 9000),
  });
  for (const header of ['payment-required', 'payment-response']) {
    const value = response.headers.get(header);
    if (value) res.setHeader(header, value);
  }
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
