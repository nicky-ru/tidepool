import { createServer } from 'vite';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { testnetRpc } from '../testnet-rpc.js';

const fetchLocal = globalThis.fetch;
const upstreamUrl = 'https://rpc.example.test/private';
const malformedHistory = { baseFeePerGas: ['0x100'], reward: [[], []] };
const validHistory = { baseFeePerGas: ['0x100'], reward: [['0x1', '0x1']] };
const upstream = vi.fn(async (_url: string, init: RequestInit) => {
  const call = JSON.parse(String(init.body)) as {
    id: number;
    method: string;
    params: unknown[];
  };
  const result =
    call.method === 'eth_feeHistory'
      ? call.params[0] === '0x1'
        ? validHistory
        : malformedHistory
      : '0xabc';
  return Response.json({ jsonrpc: '2.0', id: call.id, result });
});
let server: Awaited<ReturnType<typeof createServer>>;
let baseUrl: string;

beforeAll(async () => {
  vi.stubEnv('REACTIVE_RPC', upstreamUrl);
  vi.stubGlobal('fetch', upstream);
  server = await createServer({
    configFile: false,
    plugins: [testnetRpc()],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string')
    throw new Error('No RPC server address');
  baseUrl = `http://127.0.0.1:${address.port}/api`;
});

afterAll(async () => {
  await server?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function post(path: string, method: string, params: unknown[], headers = {}) {
  return fetchLocal(`${baseUrl}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  });
}

test('Brave can fall back from missing Lasna percentiles and still gets valid history', async () => {
  const rpc = 'brave-lasna-rpc';
  const missing = await post(rpc, 'eth_feeHistory', [
    '0x2',
    'latest',
    [10, 90],
  ]);
  expect(missing.status).toBe(200);
  expect(await missing.json()).toMatchObject({
    jsonrpc: '2.0',
    id: 7,
    error: { code: -32601 },
  });
  expect(upstream.mock.lastCall?.[0]).toBe(upstreamUrl);

  const latest = await post(rpc, 'eth_getBlockByNumber', ['latest', false]);
  expect(await latest.json()).toMatchObject({ result: '0xabc' });
  const valid = await post(rpc, 'eth_feeHistory', ['0x1', 'latest', [10, 90]]);
  expect(await valid.json()).toMatchObject({ result: validHistory });
});

test('only a loopback wallet request can relay a signed transaction', async () => {
  const rpc = 'brave-lasna-rpc';
  const before = upstream.mock.calls.length;
  const dashboard = await post(
    'testnet-rpc/5318007',
    'eth_sendRawTransaction',
    ['0x02ff'],
  );
  const web = await post(rpc, 'eth_sendRawTransaction', ['0x02ff'], {
    Origin: 'https://example.test',
  });
  const unauthorized = await post(rpc, 'eth_sendTransaction', [{}]);
  expect([dashboard.status, web.status, unauthorized.status]).toEqual([
    400, 403, 400,
  ]);
  expect(upstream.mock.calls).toHaveLength(before);

  const signed = await post(rpc, 'eth_sendRawTransaction', ['0x02ff']);
  expect(await signed.json()).toMatchObject({ result: '0xabc' });
  expect(JSON.parse(String(upstream.mock.lastCall?.[1].body))).toMatchObject({
    method: 'eth_sendRawTransaction',
    params: ['0x02ff'],
  });
});
