import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHostedApp } from './serverless.js';

const servers: http.Server[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

async function startProxyApp() {
  const app = buildHostedApp();
  const server = http.createServer(app);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { port };
}

async function postRpc(
  port: number,
  chainId: number | string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> {
  const payload = JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/v02/rpc/${chainId}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: raw ? JSON.parse(raw) : null,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('POST /api/v02/rpc/:chainId', () => {
  it('enforces same-origin when Origin header is present', async () => {
    const upstream = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x14a34' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', upstream);
    const { port } = await startProxyApp();

    const mismatch = await postRpc(
      port,
      84532,
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      { origin: 'https://evil.example', host: `127.0.0.1:${port}` },
    );
    expect(mismatch.status).toBe(403);
    expect(mismatch.json).toEqual({ error: 'Use the application origin' });

    const invalidOrigin = await postRpc(
      port,
      84532,
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      { origin: 'null', host: `127.0.0.1:${port}` },
    );
    expect(invalidOrigin.status).toBe(403);
    expect(invalidOrigin.json).toEqual({ error: 'Use the application origin' });

    const forwardedMismatch = await postRpc(
      port,
      84532,
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      {
        origin: 'https://app.tidepool.test',
        'x-forwarded-host': 'other.tidepool.test',
        host: 'app.tidepool.test',
      },
    );
    expect(forwardedMismatch.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const forwardedMatch = await postRpc(
      port,
      84532,
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      {
        origin: 'https://app.tidepool.test',
        'x-forwarded-host': 'app.tidepool.test',
        host: 'internal-vercel.local',
      },
    );
    expect(forwardedMatch.status).toBe(200);
    expect(forwardedMatch.json).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: '0x14a34',
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('validates single and batch RPC requests and rejects >50 or disallowed methods', async () => {
    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as
        { id: unknown } | { id: unknown }[];
      if (Array.isArray(parsed)) {
        return new Response(
          JSON.stringify(
            parsed.map((item) => ({
              jsonrpc: '2.0',
              id: item.id,
              result: '0x1',
            })),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', upstream);
    const { port } = await startProxyApp();

    const badChain = await postRpc(port, 999999, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_blockNumber',
    });
    expect(badChain.status).toBe(404);

    const disallowedSingle = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_sendRawTransaction',
      params: ['0x00'],
    });
    expect(disallowedSingle.status).toBe(400);
    expect(disallowedSingle.json).toEqual({ error: 'Unsupported RPC method' });

    const emptyBatch = await postRpc(port, 84532, []);
    expect(emptyBatch.status).toBe(400);
    expect(emptyBatch.json).toEqual({ error: 'Unsupported RPC method' });

    const disallowedInBatch = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'eth_sendTransaction', params: [] },
    ]);
    expect(disallowedInBatch.status).toBe(400);
    expect(disallowedInBatch.json).toEqual({ error: 'Unsupported RPC method' });

    const invalidItemInBatch = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      null,
    ]);
    expect(invalidItemInBatch.status).toBe(400);

    const tooLargeBatch = await postRpc(
      port,
      84532,
      Array.from({ length: 51 }, (_, index) => ({
        jsonrpc: '2.0',
        id: index + 1,
        method: 'eth_gasPrice',
        params: [],
      })),
    );
    expect(tooLargeBatch.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const maxBatch = await postRpc(
      port,
      84532,
      Array.from({ length: 50 }, (_, index) => ({
        jsonrpc: '2.0',
        id: index + 1,
        method: 'eth_gasPrice',
        params: [],
      })),
    );
    expect(maxBatch.status).toBe(200);
    expect(Array.isArray(maxBatch.json)).toBe(true);
    expect(maxBatch.json as unknown[]).toHaveLength(50);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('caches read methods with TTLs, preserves id, and forwards only uncached batch calls', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as
        { id: unknown; method: string } | { id: unknown; method: string }[];
      if (Array.isArray(parsed)) {
        // Return in reverse order to verify original order reassembly by id.
        const responses = [...parsed].reverse().map((item) => ({
          jsonrpc: '2.0',
          id: item.id,
          result:
            item.method === 'eth_blockNumber'
              ? '0x123'
              : item.method === 'eth_gasPrice'
                ? '0x456'
                : '0x789',
        }));
        return new Response(JSON.stringify(responses), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const result =
        parsed.method === 'eth_chainId'
          ? '0x14a34'
          : parsed.method === 'eth_blockNumber'
            ? '0x100'
            : '0x200';
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', upstream);
    const { port } = await startProxyApp();

    // Prime eth_chainId (300s TTL) and eth_blockNumber (5s TTL)
    const chainFirst = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_chainId',
    });
    expect(chainFirst.json).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: '0x14a34',
    });

    const chainHit = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 'req-99',
      method: 'eth_chainId',
      params: [],
    });
    expect(chainHit.status).toBe(200);
    expect(chainHit.json).toEqual({
      jsonrpc: '2.0',
      id: 'req-99',
      result: '0x14a34',
    });
    expect(upstream).toHaveBeenCalledTimes(1);

    const blockFirst = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 2,
      method: 'eth_blockNumber',
      params: [],
    });
    expect(blockFirst.json).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: '0x100',
    });
    expect(upstream).toHaveBeenCalledTimes(2);

    // Advance 3s: eth_blockNumber still fresh, eth_gasPrice uncached, eth_call uncached.
    now += 3_000;
    const mixedBatch = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 10, method: 'eth_chainId', params: [] },
      { jsonrpc: '2.0', id: 11, method: 'eth_call', params: [{ to: '0x1' }] },
      { jsonrpc: '2.0', id: 12, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 13, method: 'eth_gasPrice', params: [] },
    ]);
    expect(mixedBatch.status).toBe(200);
    expect(mixedBatch.json).toEqual([
      { jsonrpc: '2.0', id: 10, result: '0x14a34' },
      { jsonrpc: '2.0', id: 11, result: '0x789' },
      { jsonrpc: '2.0', id: 12, result: '0x100' },
      { jsonrpc: '2.0', id: 13, result: '0x456' },
    ]);
    expect(upstream).toHaveBeenCalledTimes(3);
    const forwardedBatch = JSON.parse(
      String(upstream.mock.calls[2]?.[1]?.body),
    ) as { id: number; method: string }[];
    expect(forwardedBatch.map((item) => item.method)).toEqual([
      'eth_call',
      'eth_gasPrice',
    ]);

    // Advance another 3s (6s total): eth_blockNumber expired, eth_chainId still cached (300s).
    now += 3_000;
    const after5s = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 20, method: 'eth_chainId', params: [] },
      { jsonrpc: '2.0', id: 21, method: 'eth_blockNumber', params: [] },
    ]);
    expect(after5s.status).toBe(200);
    expect(after5s.json).toEqual([
      { jsonrpc: '2.0', id: 20, result: '0x14a34' },
      { jsonrpc: '2.0', id: 21, result: '0x123' },
    ]);
    expect(upstream).toHaveBeenCalledTimes(4);
    const forwardedAfter5s = JSON.parse(
      String(upstream.mock.calls[3]?.[1]?.body),
    ) as { method: string }[];
    expect(forwardedAfter5s.map((item) => item.method)).toEqual([
      'eth_blockNumber',
    ]);

    // Advance past 300s: eth_chainId also expires.
    now += 300_000;
    await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 30,
      method: 'eth_chainId',
    });
    expect(upstream).toHaveBeenCalledTimes(5);
  });

  it('never caches non-cacheable methods, non-200 HTTP responses, or JSON-RPC errors', async () => {
    let mode: '429' | '400' | 'rpc-error' | 'ok' = '429';
    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as
        { id: unknown; method: string } | { id: unknown; method: string }[];
      if (mode === '429') {
        return new Response(JSON.stringify({ error: 'rate limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (mode === '400') {
        return new Response(JSON.stringify({ error: 'bad request' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (Array.isArray(parsed)) {
        return new Response(
          JSON.stringify(
            parsed.map((item) =>
              item.method === 'eth_getLogs'
                ? {
                    jsonrpc: '2.0',
                    id: item.id,
                    error: { code: -32000, message: 'range too wide' },
                  }
                : { jsonrpc: '2.0', id: item.id, result: '0xabc' },
            ),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (mode === 'rpc-error') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32000, message: 'execution reverted' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', upstream);
    const { port } = await startProxyApp();

    const rateLimited = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_blockNumber',
    });
    expect(rateLimited.status).toBe(429);

    mode = '400';
    const badReq = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 2,
      method: 'eth_blockNumber',
    });
    expect(badReq.status).toBe(400);

    mode = 'rpc-error';
    const rpcErr = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 3,
      method: 'eth_blockNumber',
    });
    expect(rpcErr.status).toBe(200);
    expect(rpcErr.json).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32000, message: 'execution reverted' },
    });

    mode = 'ok';
    const ok = await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 4,
      method: 'eth_blockNumber',
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ jsonrpc: '2.0', id: 4, result: '0x1' });
    expect(upstream).toHaveBeenCalledTimes(4);

    // Partial batch error: eth_getLogs error is NOT cached, eth_getBalance IS cached.
    const batchWithError = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 5, method: 'eth_getLogs', params: [] },
      { jsonrpc: '2.0', id: 6, method: 'eth_getBalance', params: ['0x1'] },
    ]);
    expect(batchWithError.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(5);

    const retryBatch = await postRpc(port, 84532, [
      { jsonrpc: '2.0', id: 7, method: 'eth_getLogs', params: [] },
      { jsonrpc: '2.0', id: 8, method: 'eth_getBalance', params: ['0x1'] },
    ]);
    expect(retryBatch.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(6);
    const retriedMethods = (
      JSON.parse(String(upstream.mock.calls[5]?.[1]?.body)) as {
        method: string;
      }[]
    ).map((item) => item.method);
    expect(retriedMethods).toEqual(['eth_getLogs']);

    // Non-cacheable methods always hit upstream.
    for (const method of [
      'eth_estimateGas',
      'eth_gasPrice',
      'eth_maxPriorityFeePerGas',
      'eth_getTransactionReceipt',
    ]) {
      await postRpc(port, 84532, { jsonrpc: '2.0', id: 1, method });
      await postRpc(port, 84532, { jsonrpc: '2.0', id: 2, method });
    }
    expect(upstream).toHaveBeenCalledTimes(14);
  });

  it('bounds cache size to 500 entries with LRU eviction', async () => {
    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { id: unknown };
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', upstream);
    const { port } = await startProxyApp();

    for (let i = 0; i < 501; i++) {
      const addr = '0x' + i.toString(16).padStart(40, '0');
      const res = await postRpc(port, 84532, {
        jsonrpc: '2.0',
        id: i,
        method: 'eth_getBalance',
        params: [addr, 'latest'],
      });
      expect(res.status).toBe(200);
    }
    expect(upstream).toHaveBeenCalledTimes(501);

    // Entry 1 is still cached; entry 0 was evicted.
    await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getBalance',
      params: ['0x' + (1).toString(16).padStart(40, '0'), 'latest'],
    });
    expect(upstream).toHaveBeenCalledTimes(501);

    await postRpc(port, 84532, {
      jsonrpc: '2.0',
      id: 0,
      method: 'eth_getBalance',
      params: ['0x' + (0).toString(16).padStart(40, '0'), 'latest'],
    });
    expect(upstream).toHaveBeenCalledTimes(502);
  });
});
