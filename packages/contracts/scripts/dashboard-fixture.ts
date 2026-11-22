import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { json } from 'node:stream/consumers';
import { isHash, parseEther, type Hex } from 'viem';
import {
  createThresholdFixture,
  mined,
} from '../test-support/threshold-fixture.js';

const releases: (() => void | Promise<void>)[] = [];
const onboarding = process.env.DASHBOARD_FIXTURE_MODE === 'onboarding';
const fixture = await createThresholdFixture(
  (release) => releases.push(release),
  { emptyRegistry: onboarding },
);
async function openSettlement() {
  const { prepares } = await fixture.buyThreshold();
  const match = await fixture.current();
  return { match, commits: await fixture.prepare(prepares, match) };
}
const active = onboarding ? undefined : await openSettlement();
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
  ...(onboarding ? { roles: fixture.roles } : {}),
};
const readMethods = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getTransactionReceipt',
]);
const lasnaEstimateMethods = new Set([
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_maxPriorityFeePerGas',
]);

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

async function settle() {
  assert(active);
  for (const commit of active.commits) {
    const { next } = await fixture.pay(commit, active.match.id);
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
  if (request.method === 'POST' && request.url === '/settle' && active) {
    settlement ??= settle();
    await settlement;
    send(response, 200, { matchId: active.match.id });
    return;
  }
  if (onboarding && request.method === 'POST' && request.url === '/relay') {
    // Test-controlled delivery lets the UI observe an on-chain registration
    // receipt while the coordinator is still waiting for authenticated reports.
    const body: unknown = await json(request);
    assert(typeof body === 'string' && isHash(body));
    await fixture.drainSetup(body);
    send(response, 200, {});
    return;
  }
  if (onboarding && request.method === 'POST' && request.url === '/debt') {
    const { preferred, source } = fixture;
    for (const route of [preferred, source]) {
      await mined(
        route.client,
        await route.proxy.write.setDebt([
          route.router.address,
          parseEther('0.01'),
        ]),
      );
    }
    await preferred.testClient.setBalance({
      address: preferred.router.address,
      value: parseEther('0.02'),
    });
    send(response, 200, {});
    return;
  }
  const rpcChain = request.url?.match(/^\/rpc\/(\d+)$/);
  const chainId = Number(rpcChain?.[1]);
  const provider = providers.get(chainId);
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
  const lasnaOnboarding = onboarding && chainId === fixture.lasna.chainId;
  if (
    !rpc.method ||
    (!readMethods.has(rpc.method) &&
      !(onboarding && rpc.method === 'eth_sendTransaction') &&
      !(lasnaOnboarding && lasnaEstimateMethods.has(rpc.method)))
  ) {
    send(response, 200, {
      ...envelope,
      error: { code: -32601, message: 'Fixture RPC method unavailable' },
    });
    return;
  }
  try {
    if (lasnaOnboarding && rpc.method === 'eth_maxPriorityFeePerGas') {
      send(response, 200, { ...envelope, result: '0x0' });
      return;
    }
    if (rpc.method === 'eth_sendTransaction') {
      const [transaction] = (rpc.params ?? []) as [{ chainId: Hex }];
      assert(Number(transaction?.chainId) === chainId);
    }
    const result: unknown = await provider.request({
      method: rpc.method,
      params: rpc.params ?? [],
    });
    if (lasnaOnboarding && rpc.method === 'eth_feeHistory') {
      const history = result as { gasUsedRatio: number[] };
      send(response, 200, {
        ...envelope,
        result: { ...history, reward: history.gasUsedRatio.map(() => []) },
      });
      return;
    }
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
