import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  testnetDeployment,
  testnetNetworks,
} from '@reactive402/shared/testnet';
import { loadEnv, type Plugin } from 'vite';

const envDirectory = fileURLToPath(new URL('../..', import.meta.url));
const routes = [testnetDeployment.coordinator, ...testnetDeployment.chains];
const dashboardMethods = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_estimateGas',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas',
]);
const walletMethods = new Set([
  ...dashboardMethods,
  'eth_feeHistory',
  'eth_gasPrice',
  'eth_getBlockByHash',
  'eth_getCode',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_sendRawTransaction',
  'net_version',
]);

function sendJson(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function rpcProxy(upstream: string, wallet = false) {
  const methods = wallet ? walletMethods : dashboardMethods;
  return (req: IncomingMessage, res: ServerResponse) => {
    if (
      wallet &&
      (req.socket.remoteAddress !== '127.0.0.1' ||
        req.headers.origin ||
        !/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host ?? ''))
    ) {
      sendJson(res, 403, '{"error":"Brave RPC requires a loopback client"}');
      return;
    }
    if (
      req.method !== 'POST' ||
      req.url !== '/' ||
      req.headers['content-type']?.split(';', 1)[0] !== 'application/json'
    ) {
      sendJson(res, 400, '{"error":"Expected a JSON-RPC POST"}');
      return;
    }
    void forwardRpc(req, res, upstream, methods).catch(() =>
      sendJson(res, 502, '{"error":"Testnet RPC unavailable"}'),
    );
  };
}

async function forwardRpc(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: string,
  methods: ReadonlySet<string>,
) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk as string;
    if (body.length > 64 * 1024) {
      sendJson(res, 413, '{"error":"RPC request too large"}');
      return;
    }
  }
  const call = JSON.parse(body) as {
    method?: string;
    params?: unknown[];
    id?: string | number | null;
  } | null;
  if (!call?.method || !methods.has(call.method)) {
    sendJson(res, 400, '{"error":"Unsupported RPC method"}');
    return;
  }
  const response = await fetch(upstream, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(9_000),
  });
  if (!response.ok) throw new Error('Upstream HTTP error');
  const payload = await response.text();
  if (
    call.method === 'eth_feeHistory' &&
    Array.isArray(call.params?.[2]) &&
    call.params[2].length
  ) {
    const history = JSON.parse(payload) as { result?: { reward?: unknown } };
    const reward = history.result?.reward;
    if (
      Array.isArray(reward) &&
      reward.length > 0 &&
      reward.every((row) => Array.isArray(row) && row.length === 0)
    ) {
      // Brave falls back to the latest block when percentile history is unavailable.
      sendJson(
        res,
        200,
        JSON.stringify({
          jsonrpc: '2.0',
          id: call.id ?? null,
          error: {
            code: -32601,
            message: 'Fee history percentiles unavailable',
          },
        }),
      );
      return;
    }
  }
  sendJson(res, 200, payload);
}

export function testnetRpc(): Plugin {
  return {
    name: 'reactive402-testnet-rpc',
    configureServer(server) {
      const env = loadEnv(
        server.config.mode,
        envDirectory,
        routes.map(({ rpcEnv }) => rpcEnv),
      );
      for (const { chainId, rpcEnv } of routes) {
        const upstream =
          env[rpcEnv] || testnetNetworks.get(chainId)?.rpcUrls.default.http[0];
        if (!upstream || URL.parse(upstream)?.protocol !== 'https:')
          throw new Error(`Set ${rpcEnv} to an HTTPS RPC URL`);

        server.middlewares.use(
          `/api/testnet-rpc/${chainId}`,
          rpcProxy(upstream),
        );
        if (chainId === testnetDeployment.coordinator.chainId) {
          server.middlewares.use(
            '/api/brave-lasna-rpc',
            rpcProxy(upstream, true),
          );
        }
      }
    },
  };
}
