import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import {
  encodeAbiParameters,
  keccak256,
  stringToHex,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';

const SYSTEM = '0x8888888888888888888888888888888888888888' as const;
const address = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const topic = (text: string) => BigInt(keccak256(stringToHex(text)));
const ids = [84532, 11155111, 1301, 10, 2, 42161];
const REPORT = topic(
  'Report(uint256,address,address,bytes32,uint8,uint256,uint256)',
);
const REGISTERED = topic('Registered(address,address)');
const TRANSFER = topic('Transfer(address,address,uint256)');

async function setup(
  options: {
    sources?: Record<number, bigint>;
    maker?: bigint;
    threshold?: bigint;
    preferred?: number;
    accepted?: number[];
  } = {},
) {
  const connection = await network.create();
  const { viem } = connection;
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();
  const merchant = wallets[0]!;
  const maker = wallets[1]!;
  const outsider = wallets[2]!;
  const systemCode = await viem.deployContract('CoordinatorSystem');
  const bytecode = await publicClient.getCode({ address: systemCode.address });
  assert.ok(bytecode);
  await testClient.setCode({ address: SYSTEM, bytecode });
  const system = await viem.getContractAt('CoordinatorSystem', SYSTEM);
  const coordinator = await viem.deployContract('Coordinator', [
    merchant.account.address,
    maker.account.address,
    merchant.account.address,
  ]);
  let position = 100n;
  const state = new Map(
    ids.map((id, i) => [
      id,
      {
        router: address(100 + i),
        token: address(200 + i),
        merchantVault: address(300 + i),
        makerVault: address(400 + i),
        merchant: options.sources?.[id] ?? 0n,
        maker: options.maker ?? 50_000_000n,
      },
    ]),
  );
  const raw = (
    id: number,
    emitter: Address,
    topic0: bigint,
    data: Hex,
    at = ++position,
    index = 0n,
  ) => ({
    chainId: BigInt(id),
    contractAddress: emitter,
    topic0,
    topic1: 0n,
    topic2: 0n,
    topic3: 0n,
    data,
    blockNumber: at,
    opCode: 1n,
    blockHash: at * 1000n + 7n,
    txHash: at * 1000n + 11n,
    logIndex: index,
  });
  async function relay(record: ReturnType<typeof raw>) {
    await system.write.relay([coordinator.address, record]);
  }
  async function report(
    id: number,
    matchId: Hex = zeroHash,
    legState = 0,
    overrides: {
      generation?: bigint;
      at?: bigint;
      index?: bigint;
      merchant?: bigint;
      maker?: bigint;
    } = {},
  ) {
    const s = state.get(id)!;
    const c = await coordinator.read.chainView([BigInt(id)]);
    const data = encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'uint8' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [
        overrides.generation ?? c.generation,
        s.merchantVault,
        s.makerVault,
        matchId,
        legState,
        overrides.merchant ?? s.merchant,
        overrides.maker ?? s.maker,
      ],
    );
    await relay(raw(id, s.router, REPORT, data, overrides.at, overrides.index));
  }
  async function deposit(
    id: number,
    amount: bigint,
    options_: {
      from?: Address;
      maker?: boolean;
      at?: bigint;
      index?: bigint;
    } = {},
  ) {
    const s = state.get(id)!;
    const log = raw(
      id,
      s.token,
      TRANSFER,
      encodeAbiParameters([{ type: 'uint256' }], [amount]),
      options_.at,
      options_.index,
    );
    log.opCode = 3n;
    log.topic1 = BigInt(options_.from ?? address(999));
    log.topic2 = BigInt(options_.maker ? s.makerVault : s.merchantVault);
    await relay(log);
  }
  for (const id of ids) {
    const s = state.get(id)!;
    await coordinator.write.registerChain([BigInt(id), s.router, s.token]);
    await relay(
      raw(
        id,
        s.router,
        REGISTERED,
        encodeAbiParameters(
          [{ type: 'address' }, { type: 'address' }],
          [s.merchantVault, s.makerVault],
        ),
      ),
    );
    assert.ok(
      (await system.read.lastSubscriptionSequence()) <
        (await system.read.lastCallbackSequence()),
    );
    await report(id);
  }
  await coordinator.write.configure([
    BigInt(options.preferred ?? 84532),
    10_000_000n,
    options.threshold ?? 10_000_000n,
    (options.accepted ?? ids).map(BigInt),
    ids.map(BigInt),
  ]);
  for (const id of ids) await report(id);
  async function current() {
    const id = await coordinator.read.activeMatch();
    return { id, value: await coordinator.read.getMatch([id]) };
  }
  async function settle() {
    const { id, value } = await current();
    assert.notEqual(id, zeroHash);
    const terms = value[0];
    const source = Number(terms.sourceChainId),
      destination = Number(terms.destinationChainId);
    await report(source, id, 1);
    await report(destination, id, 1);
    assert.equal((await coordinator.read.getMatch([id]))[2], 1);
    const s = state.get(source)!,
      d = state.get(destination)!;
    s.merchant -= terms.gross;
    s.maker += terms.gross;
    d.maker -= terms.net;
    d.merchant += terms.net;
    await report(source, id, 5);
    await report(destination, id, 5);
    assert.equal((await coordinator.read.getMatch([id]))[1], 4);
    return terms;
  }
  return {
    connection,
    viem,
    publicClient,
    testClient,
    merchant,
    maker,
    outsider,
    system,
    coordinator,
    state,
    raw,
    relay,
    report,
    deposit,
    current,
    settle,
  };
}

void describe('Omni coordinator canonical-log simulation', () => {
  void test('authenticates system and origin, prefunded initialization, narrow subscriptions and leading callback identity', async () => {
    const f = await setup({ sources: { 1301: 25_000_000n } });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      25_000_000n,
    );
    assert.equal(await f.system.read.subscriptions(), 24n);
    const s = f.state.get(1301)!;
    const forged = f.raw(
      1301,
      s.router,
      REPORT,
      encodeAbiParameters(
        [
          { type: 'uint256' },
          { type: 'address' },
          { type: 'address' },
          { type: 'bytes32' },
          { type: 'uint8' },
          { type: 'uint256' },
          { type: 'uint256' },
        ],
        [2n, s.merchantVault, s.makerVault, zeroHash, 0, 999n, 0n],
      ),
    );
    await assert.rejects(f.coordinator.write.react([forged]));
    await f.relay({ ...forged, contractAddress: address(999) });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      25_000_000n,
    );
    await assert.rejects(
      f.coordinator.write.configure(
        [84532n, 10_000_000n, 10_000_000n, [], []],
        { account: f.outsider.account },
      ),
    );
    await assert.rejects(
      f.coordinator.write.reconcile([1301n], { account: f.outsider.account }),
    );
    await assert.rejects(
      f.coordinator.write.registerChain([1301n, address(901), address(902)]),
    );
    const malformed = encodeAbiParameters(
      Array.from({ length: 7 }, () => ({ type: 'uint256' }) as const),
      [2n, 2n ** 200n, BigInt(s.makerVault), 0n, 0n, 999n, 0n],
    );
    await f.relay(f.raw(1301, s.router, REPORT, malformed));
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      25_000_000n,
    );
    await f.coordinator.write.registerChain([99n, address(991), address(992)]);
    await f.coordinator.write.registerChain([100n, address(993), address(994)]);
    await assert.rejects(
      f.coordinator.write.registerChain([101n, address(995), address(996)]),
    );
    await f.coordinator.write.setPaused([false]);
    const request = await f.system.read.lastRequest();
    assert.equal(request.chainId, 84532n);
    assert.equal(
      request.recipient.toLowerCase(),
      f.state.get(84532)!.router.toLowerCase(),
    );
    assert.equal(request.payload.slice(10, 74), '0'.repeat(64));
    assert.equal(request.gasLimit, 2_000_000n);
  });

  void test('native balance, provider reserve and debt remain distinct', async () => {
    const f = await setup();
    await f.merchant.sendTransaction({
      to: f.coordinator.address,
      value: 100n,
    });
    await f.coordinator.write.fundReserve({ value: 50n });
    assert.deepEqual(await f.coordinator.read.fundingStatus(), [100n, 50n, 0n]);
    await assert.rejects(
      f.coordinator.write.coverDebt({ account: f.outsider.account }),
    );
    await f.coordinator.write.coverDebt();
  });

  void test('six-chain largest balance and numeric ties; acceptance disabled still sweeps', async () => {
    const f = await setup({
      sources: { 2: 25_000_000n, 10: 25_000_000n },
      accepted: [84532],
    });
    await f.coordinator.write.setPaused([false]);
    assert.equal((await f.current()).value[0].sourceChainId, 2n);
    await f.settle();
    assert.equal((await f.current()).value[0].sourceChainId, 10n);
    await f.settle();
    assert.equal((await f.current()).value[0].sourceChainId, 2n);
    await f.settle();
    await f.settle();
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    assert.equal(
      (await f.coordinator.read.chainView([2n])).merchantBalance,
      5_000_000n,
    );
    assert.equal(
      (await f.coordinator.read.chainView([10n])).merchantBalance,
      5_000_000n,
    );
  });

  void test('arbitrary selected preferred/source pairs work in both directions', async () => {
    for (const [source, destination] of [
      [1301, 84532],
      [84532, 1301],
      [2, 42161],
      [42161, 2],
    ] as const) {
      const f = await setup({
        sources: { [source]: 10_000_000n },
        preferred: destination,
      });
      await f.coordinator.write.setPaused([false]);
      const m = await f.current();
      assert.equal(m.value[0].sourceChainId, BigInt(source));
      assert.equal(m.value[0].destinationChainId, BigInt(destination));
      await f.settle();
      assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    }
  });

  void test('threshold greater than lot reapplies; depleted maker top-up resumes', async () => {
    const f = await setup({
      sources: { 1301: 25_000_000n },
      threshold: 20_000_000n,
    });
    await f.coordinator.write.setPaused([false]);
    await f.settle();
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      15_000_000n,
    );
    const d = await setup({
      sources: { 1301: 25_000_000n },
      maker: 9_950_000n,
    });
    await d.coordinator.write.setPaused([false]);
    await d.settle();
    assert.equal(await d.coordinator.read.activeMatch(), zeroHash);
    d.state.get(84532)!.maker += 9_950_000n;
    await d.deposit(84532, 9_950_000n, { maker: true });
    assert.notEqual(await d.coordinator.read.activeMatch(), zeroHash);
    await d.settle();
    assert.equal(await d.coordinator.read.activeMatch(), zeroHash);
  });

  void test('9.99 plus canonical 0.01 crosses threshold exactly once', async () => {
    const f = await setup({ sources: { 1301: 9_990_000n } });
    await f.coordinator.write.setPaused([false]);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    await f.deposit(1301, 10_000n, { at: 500n });
    const id = await f.coordinator.read.activeMatch();
    assert.notEqual(id, zeroHash);
    await f.deposit(1301, 10_000n, { at: 500n });
    assert.equal(await f.coordinator.read.activeMatch(), id);
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      10_000_000n,
    );
  });

  void test('reject/cancel waits for both tombstones; unchanged inventory cannot retry-storm', async () => {
    const f = await setup({ sources: { 1301: 25_000_000n } });
    await f.coordinator.write.setPaused([false]);
    const { id } = await f.current();
    await f.report(1301, id, 2);
    assert.equal((await f.current()).value[2], 2);
    await f.report(1301, id, 3);
    assert.equal(await f.coordinator.read.activeMatch(), id);
    await f.report(84532, id, 3);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    await f.report(1301, id, 3);
    await f.report(1301);
    await f.report(84532);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    f.state.get(1301)!.merchant += 1n;
    await f.deposit(1301, 1n);
    assert.notEqual(await f.coordinator.read.activeMatch(), zeroHash);
    assert.notEqual(await f.coordinator.read.activeMatch(), id);
  });

  void test('a rejected largest source yields to another and preferred rejection suppresses all sources', async () => {
    const f = await setup({ sources: { 2: 25_000_000n, 10: 20_000_000n } });
    await f.coordinator.write.setPaused([false]);
    let id = await f.coordinator.read.activeMatch();
    await f.report(2, id, 2);
    await f.report(2, id, 3);
    await f.report(84532, id, 3);
    assert.equal((await f.current()).value[0].sourceChainId, 10n);
    id = await f.coordinator.read.activeMatch();
    await f.report(84532, id, 2);
    await f.report(10, id, 3);
    await f.report(84532, id, 3);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    await f.deposit(2, 10_000_000n);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    await f.deposit(84532, 1n, { maker: true });
    assert.notEqual(await f.coordinator.read.activeMatch(), zeroHash);
  });

  void test('deadline boundary cancels irreversibly despite reordered prepared receipts', async () => {
    const f = await setup({ sources: { 1301: 25_000_000n } });
    await f.coordinator.write.setPaused([false]);
    const { id, value } = await f.current();
    await f.report(1301, id, 1);
    await f.testClient.setNextBlockTimestamp({ timestamp: value[0].deadline });
    await f.report(84532, id, 1);
    assert.equal((await f.current()).value[2], 2);
    await f.report(1301, id, 1);
    await f.report(84532, id, 1);
    assert.equal((await f.current()).value[2], 2);
    await assert.rejects(f.coordinator.write.expire());
    await f.report(1301, id, 3);
    await f.report(84532, id, 3);
    assert.equal((await f.coordinator.read.getMatch([id]))[1], 5);
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
  });

  void test('commit is irrevocable; one paid leg, fresh snapshot before PAID, and status recovery', async () => {
    const f = await setup({ sources: { 1301: 10_000_000n } });
    await f.coordinator.write.setPaused([false]);
    const { id, value } = await f.current();
    await f.report(1301, id, 1);
    await f.report(84532, id, 1);
    await f.coordinator.write.setPaused([true]);
    await assert.rejects(
      f.coordinator.write.configure([84532n, 10_000_000n, 10_000_000n, [], []]),
    );
    await f.testClient.setNextBlockTimestamp({
      timestamp: value[0].deadline + 10n,
    });
    await assert.rejects(f.coordinator.write.expire());
    await f.coordinator.write.retryDecision();
    await assert.rejects(f.coordinator.write.retryDecision());
    f.state.get(1301)!.merchant = 0n;
    f.state.get(1301)!.maker += 10_000_000n;
    await f.report(1301, zeroHash, 0, { at: 500n });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantReserved,
      10_000_000n,
    );
    await f.report(1301, id, 5, { at: 499n });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      0n,
    );
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantReserved,
      0n,
    );
    await f.coordinator.write.requestStatus();
    await f.report(84532, id, 4);
    assert.equal(await f.coordinator.read.activeMatch(), id);
    f.state.get(84532)!.maker -= 9_950_000n;
    f.state.get(84532)!.merchant += 9_950_000n;
    await f.report(84532, id, 5, { at: 501n });
    assert.equal(await f.coordinator.read.activeMatch(), zeroHash);
    await f.report(1301, id, 5, { at: 502n });
    assert.equal((await f.coordinator.read.getMatch([id]))[1], 4);
    assert.equal((await f.coordinator.read.getMatch([id]))[2], 1);
  });

  void test('generation mismatch cannot activate reconciliation; newer credits survive older reports', async () => {
    const f = await setup({ sources: { 1301: 10n } });
    await f.coordinator.write.reconcile([1301n]);
    const generation = (await f.coordinator.read.chainView([1301n])).generation;
    await f.deposit(1301, 3n, { at: 505n });
    await f.report(1301, zeroHash, 0, {
      generation: generation - 1n,
      at: 510n,
      merchant: 999n,
    });
    assert.equal((await f.coordinator.read.chainView([1301n])).readiness, 2);
    await f.report(1301, zeroHash, 0, { generation, at: 500n, merchant: 12n });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      15n,
    );
    assert.equal((await f.coordinator.read.chainView([1301n])).readiness, 3);
    await f.report(1301, zeroHash, 0, { generation, at: 490n, merchant: 2n });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      15n,
    );
  });

  void test('managed incoming defers paired credit, snapshot can precede its Transfer without double counting', async () => {
    const f = await setup({ sources: { 1301: 20n } });
    const s = f.state.get(1301)!;
    await f.deposit(1301, 10n, { from: s.makerVault, at: 500n });
    assert.equal((await f.coordinator.read.chainView([1301n])).readiness, 4);
    await f.report(1301, zeroHash, 0, {
      at: 501n,
      merchant: 30n,
      maker: s.maker - 10n,
    });
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      30n,
    );
    await f.deposit(1301, 10n, { from: s.makerVault, at: 500n });
    assert.equal((await f.coordinator.read.chainView([1301n])).readiness, 3);
    assert.equal(
      (await f.coordinator.read.chainView([1301n])).merchantBalance,
      30n,
    );
  });
});
