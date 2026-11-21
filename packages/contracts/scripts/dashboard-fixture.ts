import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { json } from 'node:stream/consumers';
import { createThresholdFixture } from '../test-support/threshold-fixture.js';

const releases: (() => void | Promise<void>)[] = [];
const fixture = await createThresholdFixture((release) =>
  releases.push(release),
);
const { prepares } = await fixture.buyThreshold();
const match = await fixture.current();
const commits = await fixture.prepare(prepares, match);
const providers = new Map(
  [fixture.lasna, ...fixture.routes].map(({ chainId, provider }) => [
    chainId,
    provider,
  ]),
);
const deployment = {
  coordinator: {
    ...fixture.deployment.coordinator,
    startBlock: fixture.deployment.coordinator.startBlock.toString(),
  },
  chains: fixture.deployment.chains.map((chain) => ({
    ...chain,
    startBlock: chain.startBlock.toString(),
  })),
};
const readMethods = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getLogs',
]);

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

async function settle() {
  for (const commit of commits) {
    const { next } = await fixture.pay(commit, match.id);
    assert.equal(next.length, 0);
  }
  assert.equal((await fixture.adapter.read()).current, null);
}

let settlement: Promise<void> | undefined;

async function handle(request: IncomingMessage, response: ServerResponse) {
  if (request.method === 'GET' && request.url === '/deployment') {
    send(response, 200, deployment);
    return;
  }
  if (request.method === 'POST' && request.url === '/settle') {
    settlement ??= settle();
    await settlement;
    send(response, 200, { matchId: match.id });
    return;
  }
  const rpcChain = request.url?.match(/^\/rpc\/(\d+)$/);
  const provider = providers.get(Number(rpcChain?.[1]));
  if (request.method !== 'POST' || !provider) {
    send(response, 404, { error: 'Fixture route unavailable' });
    return;
  }

  const rpc = (await json(request)) as {
    id?: unknown;
    method?: string;
    params?: unknown[];
  };
  const envelope = { jsonrpc: '2.0', id: rpc.id ?? null };
  if (!rpc.method || !readMethods.has(rpc.method)) {
    send(response, 200, {
      ...envelope,
      error: { code: -32601, message: 'Fixture RPC supports reads only' },
    });
    return;
  }
  try {
    const result: unknown = await provider.request({
      method: rpc.method,
      params: rpc.params ?? [],
    });
    send(response, 200, { ...envelope, result });
  } catch (error) {
    send(response, 200, {
      ...envelope,
      error: { code: -32000, message: String(error) },
    });
  }
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error: unknown) => {
    send(response, 500, { error: String(error) });
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
releases.push(
  () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ),
);

let stopping: Promise<void> | undefined;
function shutdown() {
  stopping ??= (async () => {
    for (const release of releases.reverse()) await release();
  })();
  void stopping.catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
console.log(`REACTIVE402_FIXTURE_URL=http://127.0.0.1:${address.port}`);
