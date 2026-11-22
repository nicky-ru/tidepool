import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Server } from 'node:http';
import { network } from 'hardhat';
import {
  isHash,
  parseEther,
  parseEventLogs,
  toEventSelector,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createViemTreasuryAdapter,
  LegState,
  type StaticChainMetadata,
  type MatchView,
} from '@reactive402/shared';
import {
  createFacilitatorApp,
  FacilitatorEngine,
  makeViemNetworkSigner,
  SqliteCoordinationStore,
} from '../../../apps/facilitator/src/index.js';
import { buyReport } from '../../../apps/merchant-api/src/buyer.js';
import {
  ConfigReader,
  createMerchantApp,
  FacilitatorGateway,
  SqliteResourceStore,
} from '../../../apps/merchant-api/src/index.js';

const coordinatorId = 5318007;
const preferredId = 84532;
const sourceId = 1301;
const systemAddress = '0x8888888888888888888888888888888888888888';
export const lot = 10_000_000n;
const seed = 9_990_000n;
const price = 10_000n;
export const net = 9_950_000n;
const transferTopic = toEventSelector('Transfer(address,address,uint256)');
const registrationTopic = toEventSelector('Registered(address,address)');
const reportTopic = toEventSelector(
  'Report(uint256,address,address,bytes32,uint8,uint256,uint256)',
);

type Cleanup = (release: () => void | Promise<void>) => void;

async function localChain(after: Cleanup, chainId: number) {
  const connection = await network.create({
    network: 'hardhatMainnet',
    override: { chainId },
  });
  after(() => connection.close());
  const client = await connection.viem.getPublicClient();
  assert.equal(await client.getChainId(), chainId);
  const testClient = await connection.viem.getTestClient();
  return {
    chainId,
    viem: connection.viem,
    client,
    testClient,
    provider: connection.provider,
  };
}

export async function mined(client: PublicClient, hash: Hex) {
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success', hash);
  return receipt;
}

async function listen(after: Cleanup, server: Server) {
  after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function paymentChain(
  after: Cleanup,
  chainId: number,
  coordinator: Address,
  operator: Address,
  createVaults: boolean,
) {
  const chain = await localChain(after, chainId);
  const [merchant, maker] = await chain.viem.getWalletClients();
  assert(merchant && maker);
  // The fixture uses identical owners on every chain, with distinct deployments.
  await chain.testClient.setNonce({
    address: merchant.account.address,
    nonce: chainId,
  });
  const token = await chain.viem.deployContract('AuthorizationToken');
  const proxy = await chain.viem.deployContract('RouterTestProxy');
  const router = await chain.viem.deployContract('Router', [
    proxy.address,
    coordinator,
    BigInt(coordinatorId),
    token.address,
    merchant.account.address,
    maker.account.address,
    operator,
  ]);
  if (createVaults) {
    await mined(chain.client, await router.write.createVault());
    await mined(
      chain.client,
      await router.write.createVault({ account: maker.account }),
    );
  }
  const merchantVault = await router.read.merchantVault();
  const makerVault = await router.read.makerVault();
  const [, tokenName, tokenVersion, domainChainId, verifyingContract] =
    await token.read.eip712Domain();
  assert.equal(domainChainId, BigInt(chainId));
  assert.equal(verifyingContract.toLowerCase(), token.address.toLowerCase());
  assert.equal(await token.read.decimals(), 6);
  const metadata: StaticChainMetadata = {
    chainId,
    name: `Local chain ${chainId}`,
    network: `eip155:${chainId}`,
    token: token.address,
    tokenName,
    tokenVersion,
    decimals: 6,
    callbackProxy: proxy.address,
    explorer: '',
    startBlock: 0n,
    ...(createVaults ? {} : { router: router.address }),
  };
  // Hardhat-only impersonation models the proxy's authenticated origin identity.
  await chain.testClient.impersonateAccount({ address: coordinator });
  await chain.testClient.setBalance({
    address: coordinator,
    value: parseEther('1'),
  });
  return {
    ...chain,
    token,
    proxy,
    router,
    merchantVault,
    makerVault,
    makerAccount: maker.account,
    metadata,
  };
}

type PaymentChain = Awaited<ReturnType<typeof paymentChain>>;
export type Delivery = { route: PaymentChain; receipt: TransactionReceipt };

export function tokenTransfers({ route, receipt }: Delivery) {
  return parseEventLogs({
    abi: route.token.abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter(
      ({ address }) =>
        address.toLowerCase() === route.token.address.toLowerCase(),
    ),
  });
}

interface Inventory {
  sourceBalance?: bigint;
  secondaryBalance?: bigint;
  preferredInventory?: bigint;
  emptyRegistry?: boolean;
}

export async function createThresholdFixture(
  after: Cleanup,
  {
    sourceBalance = seed,
    secondaryBalance = 0n,
    preferredInventory = net,
    emptyRegistry = false,
  }: Inventory = {},
) {
  const lasna = await localChain(after, coordinatorId);
  const [merchant, maker, third] = await lasna.viem.getWalletClients();
  assert(merchant && maker && third);
  const operator = emptyRegistry ? third : merchant;
  const recorder = await lasna.viem.deployContract('CoordinatorSystem');
  const code = await lasna.client.getCode({ address: recorder.address });
  assert(code);
  await lasna.testClient.setCode({ address: systemAddress, bytecode: code });
  const system = await lasna.viem.getContractAt(
    'CoordinatorSystem',
    systemAddress,
  );
  const coordinator = await lasna.viem.deployContract('Coordinator', [
    merchant.account.address,
    maker.account.address,
    operator.account.address,
  ]);
  const deployRoute = (chainId: number) =>
    paymentChain(
      after,
      chainId,
      coordinator.address,
      operator.account.address,
      !emptyRegistry,
    );
  const [preferred, source, secondary] = await Promise.all([
    deployRoute(preferredId),
    deployRoute(sourceId),
    deployRoute(11155111),
  ]);
  const routes = [preferred, source, secondary];

  async function observe(
    { route, receipt }: Delivery,
    { omitReport = false } = {},
  ) {
    const observed: TransactionReceipt[] = [];
    for (const log of receipt.logs) {
      const [topic0, topic1, topic2, topic3] = log.topics;
      const origin = log.address.toLowerCase();
      const routerReport =
        origin === route.router.address.toLowerCase() &&
        (topic0 === registrationTopic || topic0 === reportTopic);
      const incoming =
        origin === route.token.address.toLowerCase() &&
        topic0 === transferTopic &&
        topic2 !== undefined &&
        [route.merchantVault, route.makerVault].some(
          (vault) => BigInt(vault) === BigInt(topic2),
        );
      if (omitReport && routerReport && topic0 === reportTopic) continue;
      if (!routerReport && !incoming) continue;
      assert(topic0 && log.blockHash && log.transactionHash);
      assert(log.blockNumber !== null && log.logIndex !== null);
      const hash = await system.write.relay([
        coordinator.address,
        {
          chainId: BigInt(route.chainId),
          contractAddress: log.address,
          topic0: BigInt(topic0),
          topic1: BigInt(topic1 ?? 0),
          topic2: BigInt(topic2 ?? 0),
          topic3: BigInt(topic3 ?? 0),
          data: log.data,
          blockNumber: log.blockNumber,
          opCode: incoming ? 3n : 1n,
          blockHash: BigInt(log.blockHash),
          txHash: BigInt(log.transactionHash),
          logIndex: BigInt(log.logIndex),
        },
      ]);
      observed.push(await mined(lasna.client, hash));
    }
    return observed;
  }

  function callbackRequests(...receipts: TransactionReceipt[]) {
    return parseEventLogs({
      abi: system.abi,
      eventName: 'Request',
      logs: receipts.flatMap(({ logs }) => logs),
    });
  }

  type CallbackRequest = ReturnType<typeof callbackRequests>[number];

  async function deliver({
    address,
    args,
  }: CallbackRequest): Promise<Delivery> {
    assert.equal(address.toLowerCase(), systemAddress.toLowerCase());
    assert.equal(
      args.requester.toLowerCase(),
      coordinator.address.toLowerCase(),
    );
    const route = routes.find(
      ({ chainId }) => BigInt(chainId) === args.chainId,
    );
    assert(route);
    assert.equal(
      args.recipient.toLowerCase(),
      route.router.address.toLowerCase(),
    );
    const hash = await route.proxy.write.deliver(
      [args.recipient, args.payload],
      { account: coordinator.address, gas: args.gasLimit },
    );
    return { route, receipt: await mined(route.client, hash) };
  }

  async function dispatch(receipt: TransactionReceipt) {
    const deliveries: Delivery[] = [];
    for (const request of callbackRequests(receipt)) {
      deliveries.push(await deliver(request));
    }
    return deliveries;
  }

  async function drainSetup(hash: Hex) {
    const receipts = [await mined(lasna.client, hash)];
    for (let cursor = 0; cursor < receipts.length; cursor++) {
      assert(cursor < 32, 'onboarding must converge');
      for (const delivery of await dispatch(receipts[cursor]!)) {
        receipts.push(...(await observe(delivery)));
      }
    }
  }

  if (emptyRegistry) {
    await mined(
      source.client,
      await source.token.write.mint([merchant.account.address, sourceBalance]),
    );
    await mined(
      preferred.client,
      await preferred.token.write.mint([
        maker.account.address,
        preferredInventory,
      ]),
    );
  } else {
    await mined(
      source.client,
      await source.token.write.mint([source.merchantVault, sourceBalance]),
    );
    await mined(
      preferred.client,
      await preferred.token.write.mint([
        preferred.makerVault,
        preferredInventory,
      ]),
    );
    if (secondaryBalance > 0n) {
      await mined(
        secondary.client,
        await secondary.token.write.mint([
          secondary.merchantVault,
          secondaryBalance,
        ]),
      );
    }
    for (const route of routes) {
      await drainSetup(
        await coordinator.write.registerChain([
          BigInt(route.chainId),
          route.router.address,
          route.token.address,
        ]),
      );
    }
    const ids = routes.map(({ chainId }) => BigInt(chainId));
    await drainSetup(
      await coordinator.write.configure([
        BigInt(preferredId),
        lot,
        lot,
        ids,
        ids,
      ]),
    );
  }
  async function resume() {
    return callbackRequests(
      await mined(lasna.client, await coordinator.write.setPaused([false])),
    );
  }

  const deployment = {
    coordinator: {
      chainId: coordinatorId,
      address: coordinator.address,
      startBlock: 0n,
    },
    chains: routes.map(({ metadata }) => metadata),
  };
  const adapter = createViemTreasuryAdapter({
    ...deployment,
    clients: new Map(
      [lasna, ...routes].map(({ chainId, client }) => [chainId, client]),
    ),
    wallet: async () => {
      throw new Error('Fixture uses the read-only dashboard adapter');
    },
  });

  async function current() {
    const match = (await adapter.read()).current;
    assert(match, 'expected an active match');
    return match;
  }

  async function buyThreshold({ checkQuote = false } = {}) {
    assert.equal((await resume()).length, 0);
    const before = await adapter.read();
    assert.equal(before.current, null);
    assert.deepEqual(
      before.balances.find(({ chainId }) => chainId === sourceId)
        ?.observedMerchant,
      { kind: 'known', value: seed },
    );
    const buyerKey = `0x${'11'.repeat(32)}` as const;
    const buyer = privateKeyToAccount(buyerKey);
    const sponsor = privateKeyToAccount(`0x${'22'.repeat(32)}`);
    await mined(
      source.client,
      await source.token.write.mint([buyer.address, price]),
    );
    await source.testClient.setBalance({
      address: sponsor.address,
      value: parseEther('1'),
    });
    const readConfig = async () => (await adapter.read()).config;
    const apiKey = 'local-threshold-integration-only';
    const coordination = new SqliteCoordinationStore(':memory:');
    const resources = new SqliteResourceStore(':memory:');
    after(() => {
      resources.close();
      coordination.close();
    });
    const engine = new FacilitatorEngine(
      coordination,
      readConfig,
      routes.map(({ chainId, client }) =>
        makeViemNetworkSigner(chainId, sponsor, client, coordination),
      ),
    );
    const facilitatorUrl = await listen(
      after,
      createFacilitatorApp(engine, apiKey).listen(0, '127.0.0.1'),
    );
    const merchantUrl = await listen(
      after,
      createMerchantApp({
        config: new ConfigReader(readConfig),
        facilitator: new FacilitatorGateway(facilitatorUrl, apiKey),
        store: resources,
        facilitatorUrl,
      }).listen(0, '127.0.0.1'),
    );
    const reportUrl = `${merchantUrl}/report`;
    const expectedPayment = {
      asset: source.token.address,
      payTo: source.merchantVault,
      maximum: price,
    };
    if (checkQuote) {
      const quote = await fetch(`${merchantUrl}/accepts`);
      assert.equal(quote.status, 200);
      const { accepts } = (await quote.json()) as { accepts: unknown[] };
      assert.equal(accepts.length, routes.length);
      for (const [index, route] of routes.entries()) {
        const {
          network: caipId,
          token,
          tokenName,
          tokenVersion,
        } = route.metadata;
        assert.partialDeepStrictEqual(accepts[index], {
          network: caipId,
          amount: price.toString(),
          asset: token,
          payTo: route.merchantVault,
          extra: {
            name: tokenName,
            version: tokenVersion,
            revision: before.config.revision.toString(),
          },
        });
      }

      await assert.rejects(
        buyReport(reportUrl, sourceId, buyerKey, {
          ...expectedPayment,
          maximum: price - 1n,
        }),
        /maxAmountPerPayment/,
      );
      await assert.rejects(
        buyReport(reportUrl, sourceId, buyerKey, {
          ...expectedPayment,
          payTo: source.makerVault,
        }),
        /filtered out by policies/,
      );
      assert.equal(await source.token.read.balanceOf([buyer.address]), price);
      assert.equal(
        await source.token.read.balanceOf([source.merchantVault]),
        seed,
      );
    }
    const response = await buyReport(
      reportUrl,
      sourceId,
      buyerKey,
      expectedPayment,
    );
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.equal(JSON.parse(body).schema, 'reactive402.treasury-report.v1');
    const settlementHeader = response.headers.get('payment-response');
    assert(settlementHeader);
    const settled = JSON.parse(
      Buffer.from(settlementHeader, 'base64').toString(),
    ) as Record<string, unknown>;
    assert.equal(settled.success, true);
    assert.equal(settled.network, source.metadata.network);
    assert(
      typeof settled.transaction === 'string' && isHash(settled.transaction),
    );
    const purchase = await mined(source.client, settled.transaction);
    assert.equal(purchase.from.toLowerCase(), sponsor.address.toLowerCase());
    assert.equal(await source.token.read.balanceOf([buyer.address]), 0n);
    assert.equal(
      await source.token.read.balanceOf([source.merchantVault]),
      lot,
    );
    assert.equal(await coordinator.read.activeMatch(), zeroHash);

    const opened = await observe({ route: source, receipt: purchase });
    assert.equal(
      opened.length,
      1,
      'payment receipt has one subscribed Transfer',
    );
    return { purchase, prepares: callbackRequests(...opened) };
  }

  async function prepare(requests: CallbackRequest[], match: MatchView) {
    const { id, terms } = match;
    assert.equal(match.state, 'PREPARING');
    assert.equal(match.decision, 'NONE');
    assert.deepEqual(
      requests.map(({ args }) => args.chainId),
      [terms.sourceChainId, terms.destinationChainId],
    );
    const reports: TransactionReceipt[] = [];
    for (const request of requests) {
      const delivery = await deliver(request);
      assert.equal(
        await delivery.route.router.read.status([id]),
        LegState.PREPARED,
      );
      reports.push(...(await observe(delivery)));
    }
    assert.partialDeepStrictEqual(await current(), {
      id,
      state: 'COMMITTED',
      decision: 'COMMIT',
      source: 'PREPARED',
      destination: 'PREPARED',
    });
    const commits = callbackRequests(...reports);
    assert.deepEqual(
      commits.map(({ args }) => args.chainId),
      [terms.sourceChainId, terms.destinationChainId],
    );
    const [sourceCommit, preferredCommit] = commits;
    assert(sourceCommit && preferredCommit);
    return [sourceCommit, preferredCommit] as const;
  }

  async function assertPayout(payout: Delivery, matchId: Hex) {
    const { route } = payout;
    const transfers = tokenTransfers(payout);
    assert.equal(transfers.length, 1);
    const { from, to, value } = transfers[0]!.args;
    const isPreferred = route === preferred;
    assert.equal(
      from.toLowerCase(),
      (isPreferred ? route.makerVault : route.merchantVault).toLowerCase(),
    );
    assert.equal(
      to.toLowerCase(),
      (isPreferred ? route.merchantVault : route.makerVault).toLowerCase(),
    );
    assert.equal(value, isPreferred ? net : lot);
    assert.equal(await route.router.read.status([matchId]), LegState.PAID);
  }

  async function pay(request: CallbackRequest, matchId: Hex) {
    const payout = await deliver(request);
    await assertPayout(payout, matchId);
    const next = callbackRequests(...(await observe(payout)));
    return { payout, next };
  }

  return {
    adapter,
    assertPayout,
    buyThreshold,
    callbackRequests,
    coordinator,
    current,
    deliver,
    deployment,
    drainSetup,
    lasna,
    roles: {
      merchant: merchant.account.address,
      maker: maker.account.address,
      operator: operator.account.address,
    },
    observe,
    pay,
    prepare,
    preferred,
    resume,
    routes,
    secondary,
    source,
  };
}
