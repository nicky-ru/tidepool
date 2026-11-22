import { describe, expect, test } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAbiItem,
  toHex,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { abis } from './abis.js';
import {
  createViemTreasuryAdapter,
  type StaticChainMetadata,
} from './viem-adapter.js';
import { hashMatch, paymentOptions, type MatchTerms } from './protocol.js';
const address = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => toHex(n, { size: 32 });
const coordinatorId = 5318007;
const merchant = address(1),
  maker = address(2),
  operator = address(3),
  coordinator = address(4);
const ids = [2, 10, 1301, 84532, 11155111, 42161];
const chainDefinition = (id: number) =>
  defineChain({
    id,
    name: `Simulated ${id}`,
    nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['http://127.0.0.1:0'] } },
  });
function harness(withManifest = false) {
  const metadata: StaticChainMetadata[] = ids.map((chainId, i) => ({
    chainId,
    name: `Simulation ${chainId}`,
    network: `eip155:${chainId}`,
    token: address(100 + i),
    decimals: 6,
    tokenName: 'USD Coin',
    tokenVersion: '2',
    callbackProxy: address(200 + i),
    explorer: 'https://example.invalid',
    startBlock: 0n,
  }));
  const views = metadata.map((chain, i) => ({
    chainId: BigInt(chain.chainId),
    router: address(300 + i),
    token: chain.token,
    merchantVault: address(400 + i),
    makerVault: address(500 + i),
    generation: 1n,
    readiness: 3,
    accepted: true,
    sweepEnabled: true,
    merchantBalance: 30_000_000n,
    makerBalance: 40_000_000n,
    merchantReserved: 10_000_000n,
    makerReserved: 0n,
  }));
  if (withManifest) {
    metadata[0]!.router = views[0]!.router;
    metadata.push({
      ...metadata[0]!,
      chainId: 31337,
      network: 'eip155:31337',
      router: address(900),
    });
  }
  const terms: MatchTerms = {
    coordinatorChainId: BigInt(coordinatorId),
    coordinator,
    nonce: 1n,
    revision: 1n,
    sourceChainId: 2n,
    destinationChainId: 10n,
    sourceRouter: views[0]!.router,
    destinationRouter: views[1]!.router,
    sourceToken: views[0]!.token,
    destinationToken: views[1]!.token,
    sourceMerchant: views[0]!.merchantVault,
    sourceMaker: views[0]!.makerVault,
    destinationMerchant: views[1]!.merchantVault,
    destinationMaker: views[1]!.makerVault,
    gross: 10_000_000n,
    net: 9_950_000n,
    spread: 50_000n,
    deadline: 300n,
  };
  const matchId = hashMatch(terms);
  const state = {
    timestamp: 400n,
    blockNumber: 100n,
    paused: false,
    active: zeroHash as Hex,
    matchState: 2,
    decision: 1,
    sourceState: 5,
    destinationState: 1,
    failedChain: 0,
    failedFees: false,
    failedHistory: false,
    failedCoordinator: false,
    walletChain: coordinatorId,
    walletAccounts: [merchant] as Address[],
    receipt: 'success' as 'success' | 'reverted' | 'missing' | 'unavailable',
    logs: [] as { block: bigint; index: number; id: Hex }[],
    calls: [] as { chainId: number; name: string; block: unknown }[],
    sent: [] as Record<string, unknown>[],
    walletRequests: [] as number[],
  };
  function rpc(chainId: number) {
    return custom(
      {
        request: async ({ method, params }) => {
          if (
            state.failedChain === chainId ||
            (chainId === coordinatorId && state.failedCoordinator)
          )
            throw new Error('Simulated RPC unavailable');
          if (method === 'eth_chainId') return toHex(chainId);
          if (method === 'eth_blockNumber') return toHex(state.blockNumber);
          if (method === 'eth_estimateGas') return '0x2b0cc';
          if (method === 'eth_maxPriorityFeePerGas') return '0x5';
          if (method === 'eth_getBlockByNumber')
            return {
              number: toHex(state.blockNumber),
              hash: hash(999),
              timestamp: toHex(state.timestamp),
              baseFeePerGas: '0x64',
            };
          if (method === 'eth_getBalance') return toHex(1_000n);
          if (method === 'eth_call') {
            const [call, block] = params as [
              { to: Address; data: Hex },
              unknown,
            ];
            if (call.to.toLowerCase() === coordinator.toLowerCase()) {
              const decoded = decodeFunctionData({
                abi: abis.ICoordinator,
                data: call.data,
              });
              state.calls.push({ chainId, name: decoded.functionName, block });
              switch (decoded.functionName) {
                case 'configuration':
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'configuration',
                    result: [1n, state.paused, 10n, 10_000_000n, 10_000_000n],
                  });
                case 'participants':
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'participants',
                    result: [merchant, maker, operator],
                  });
                case 'chainIds':
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'chainIds',
                    result: ids.map(BigInt),
                  });
                case 'activeMatch':
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'activeMatch',
                    result: state.active,
                  });
                case 'chainView': {
                  const view = views.find((v) => v.chainId === decoded.args[0]);
                  if (!view) throw new Error('Missing test chain');
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'chainView',
                    result: view,
                  });
                }
                case 'getMatch':
                  return encodeFunctionResult({
                    abi: abis.ICoordinator,
                    functionName: 'getMatch',
                    result: [
                      terms,
                      state.matchState,
                      state.decision,
                      state.sourceState,
                      state.destinationState,
                    ],
                  });
                default:
                  throw new Error('Unexpected read');
              }
            }
            const router = views.find(
              (view) => view.router.toLowerCase() === call.to.toLowerCase(),
            );
            if (router) {
              if (state.failedFees) throw new Error('Funding ABI unavailable');
              state.calls.push({ chainId, name: 'fundingStatus', block });
              return encodeFunctionResult({
                abi: abis.IFunding,
                functionName: 'fundingStatus',
                result: [1_000n, 700n, 30n],
              });
            }
            const decoded = decodeFunctionData({
              abi: abis.IVault,
              data: call.data,
            });
            state.calls.push({ chainId, name: decoded.functionName, block });
            if (decoded.functionName === 'freeBalance')
              return encodeFunctionResult({
                abi: abis.IVault,
                functionName: 'freeBalance',
                result: 15_000_000n,
              });
            if (decoded.functionName === 'reserved')
              return encodeFunctionResult({
                abi: abis.IVault,
                functionName: 'reserved',
                result: 5_000_000n,
              });
            throw new Error('Unexpected vault read');
          }
          if (method === 'eth_getLogs') {
            if (state.failedHistory) throw new Error('History unavailable');
            const [filter] = params as [{ fromBlock: Hex; toBlock: Hex }];
            return state.logs
              .filter(
                (log) =>
                  log.block >= BigInt(filter.fromBlock) &&
                  log.block <= BigInt(filter.toBlock),
              )
              .map((log) => ({
                address: coordinator,
                blockHash: hash(999),
                blockNumber: toHex(log.block),
                logIndex: toHex(log.index),
                transactionHash: hash(log.index + 1000),
                transactionIndex: '0x0',
                removed: false,
                topics: encodeEventTopics({
                  abi: abis.ICoordinator,
                  eventName: 'MatchOpened',
                  args: { matchId: log.id },
                }),
                data: encodeAbiParameters(
                  [
                    getAbiItem({ abi: abis.ICoordinator, name: 'MatchOpened' })
                      .inputs[1],
                  ],
                  [terms],
                ),
              }));
          }
          if (method === 'eth_getTransactionReceipt') {
            if (state.receipt === 'unavailable')
              throw new Error('Receipt RPC unavailable');
            if (state.receipt === 'missing') return null;
            return {
              transactionHash: hash(700),
              transactionIndex: '0x0',
              blockHash: hash(999),
              blockNumber: '0x64',
              from: merchant,
              to: views[0]!.router,
              cumulativeGasUsed: '0x5208',
              gasUsed: '0x5208',
              contractAddress: null,
              logs: [],
              logsBloom: `0x${'0'.repeat(512)}`,
              status: state.receipt === 'success' ? '0x1' : '0x0',
              effectiveGasPrice: '0x1',
              type: '0x2',
            };
          }
          throw new Error(`Unexpected method ${method}`);
        },
      },
      { retryCount: 0 },
    );
  }
  const clients = new Map<number, PublicClient>(
    [coordinatorId, ...ids].map((chainId) => [
      chainId,
      createPublicClient({
        chain: chainDefinition(chainId),
        transport: rpc(chainId),
        cacheTime: 0,
      }),
    ]),
  );
  const adapter = createViemTreasuryAdapter({
    coordinator: {
      chainId: coordinatorId,
      address: coordinator,
      startBlock: 0n,
    },
    chains: metadata,
    clients,
    now: () => 1_000,
    historyBlockSpan: 20n,
    wallet: async (chainId) => {
      state.walletRequests.push(chainId);
      return createWalletClient({
        chain: chainDefinition(chainId),
        transport: custom(
          {
            request: async ({ method, params }) => {
              if (method === 'eth_chainId') return toHex(state.walletChain);
              if (method === 'eth_accounts') return state.walletAccounts;
              if (method === 'eth_sendTransaction') {
                state.sent.push((params as [Record<string, unknown>])[0]);
                return hash(700);
              }
              throw new Error(`Unexpected wallet method ${method}`);
            },
          },
          { retryCount: 0 },
        ),
      });
    },
  });
  return { adapter, state, views, terms, matchId, clients, metadata };
}

describe('real viem adapter over controlled JSON-RPC transport', () => {
  test('reads six chains with coherent coordinator block and separates inventory from estimates', async () => {
    const { adapter, state } = harness();
    expect(state.calls).toHaveLength(0);
    const result = await adapter.read();
    expect(result.mode).toBe('live');
    expect(result.config.chains.map((chain) => chain.chainId)).toEqual(ids);
    expect(result.config.fetchedAt).toBe(1_000);
    expect(new Set(state.calls.map((call) => call.block))).toEqual(
      new Set(['0x64']),
    );
    expect(result.balances[0]).toMatchObject({
      merchant: { kind: 'known', value: 20_000_000n },
      observedMerchant: { kind: 'known', value: 30_000_000n },
      merchantReserved: 10_000_000n,
      actualMerchantReserved: { kind: 'known', value: 5_000_000n },
      native: { kind: 'known', value: 1_000n },
      feeReserve: { kind: 'known', value: 700n },
      debt: { kind: 'known', value: 30n },
    });
    expect(state.sent).toHaveLength(0);
  });
  test('per-chain inventory, fees and history fail explicitly while config remains readable', async () => {
    const { adapter, state } = harness();
    state.failedChain = 2;
    state.failedFees = true;
    state.failedHistory = true;
    const result = await adapter.read();
    expect(result.balances[0]!.merchant.kind).toBe('unavailable');
    expect(result.balances[0]!.actualMerchantReserved?.kind).toBe(
      'unavailable',
    );
    expect(result.balances[1]!.merchant.kind).toBe('known');
    expect(result.balances[1]!.feeReserve.kind).toBe('unavailable');
    expect(result.balances[1]!.debt.kind).toBe('unavailable');
    expect(result.historyStatus?.kind).toBe('unavailable');
    state.failedCoordinator = true;
    await expect(adapter.read()).rejects.toThrow();
  });
  test('rejects mismatched canonical metadata and RPC chain configuration', async () => {
    const { adapter, views, clients } = harness();
    views[0]!.token = address(999);
    await expect(adapter.read()).rejects.toThrow(
      'Canonical token metadata mismatch',
    );
    const second = harness();
    clients.set(2, second.clients.get(10)!);
    views[0]!.token = address(100);
    const snapshot = await adapter.read();
    expect(snapshot.balances[0]!.merchant.kind).toBe('unavailable');
  });
  test('manifest deployment identities cannot replace registered payment routes', async () => {
    const { adapter, views, state } = harness(true);
    const snapshot = await adapter.read();
    expect(snapshot.config.chains.at(-1)).toMatchObject({
      chainId: 31337,
      readiness: 'UNREGISTERED',
      acceptedForPayments: false,
    });
    expect(paymentOptions(snapshot.config, 1_000)).toHaveLength(ids.length);
    expect((await adapter.readConfiguration()).chains).toHaveLength(ids.length);
    await expect(
      adapter.submit({ kind: 'registerChain', chainId: 31337 }, merchant),
    ).rejects.toThrow('Only the operator');
    expect(state.walletRequests).toEqual([]);

    views[0]!.router = address(901);
    await expect(adapter.read()).rejects.toThrow('Registered router differs');
  });
  test('routes reconciliation to coordinator and withdrawal to the proper local owner vault', async () => {
    const { adapter, state, views } = harness();
    await adapter.submit({ kind: 'reconcile', chainId: 2 }, merchant);
    expect(state.walletRequests).toEqual([coordinatorId]);
    expect(state.sent[0]!.to).toBe(coordinator);
    expect(state.sent[0]).toMatchObject({
      gas: '0x2b0cc',
      maxPriorityFeePerGas: '0x5',
      maxFeePerGas: '0xcd',
    });
    expect(
      decodeFunctionData({
        abi: abis.ICoordinator,
        data: state.sent[0]!.data as Hex,
      }),
    ).toEqual({ functionName: 'reconcile', args: [2n] });
    state.walletChain = 10;
    state.walletAccounts = [maker];
    await adapter.submit(
      { kind: 'withdraw', chainId: 10, recipient: merchant, amount: 1n },
      maker,
    );
    expect(String(state.sent[1]!.to).toLowerCase()).toBe(
      views[1]!.makerVault.toLowerCase(),
    );
    expect(state.sent[1]!.chainId).toBe('0xa');
    expect(state.sent[1]).not.toHaveProperty('maxFeePerGas');
  });
  test('blocks wrong wallet network/account and unauthorized policy edits before sending', async () => {
    const { adapter, state } = harness();
    state.walletChain = 2;
    await expect(adapter.submit({ kind: 'pause' }, merchant)).rejects.toThrow(
      'Wallet network switch required',
    );
    state.walletChain = coordinatorId;
    state.walletAccounts = [maker, merchant];
    await expect(adapter.submit({ kind: 'pause' }, merchant)).rejects.toThrow(
      'Requested wallet account unavailable',
    );
    await expect(adapter.submit({ kind: 'pause' }, maker)).rejects.toThrow(
      'Merchant required',
    );
    expect(state.sent).toHaveLength(0);
  });
  test('a committed or early undecided match cannot be expired by the adapter', async () => {
    const { adapter, state, matchId } = harness();
    state.active = matchId;
    await expect(adapter.submit({ kind: 'expire' }, merchant)).rejects.toThrow(
      'Only an expired undecided',
    );
    state.decision = 0;
    state.matchState = 1;
    state.timestamp = 299n;
    await expect(adapter.submit({ kind: 'expire' }, merchant)).rejects.toThrow(
      'Only an expired undecided',
    );
    state.timestamp = 300n;
    await adapter.submit({ kind: 'expire' }, merchant);
    expect(state.sent).toHaveLength(1);
  });
  test('funding is a provider reserve call, distinct from debt coverage', async () => {
    const { adapter, state, views } = harness();
    state.walletChain = 2;
    await adapter.submit(
      { kind: 'fundFees', chainId: 2, amount: 100n },
      merchant,
    );
    expect(state.sent[0]!.to).toBe(views[0]!.router);
    expect(state.sent[0]!.value).toBe('0x64');
    expect(
      decodeFunctionData({
        abi: abis.IFunding,
        data: state.sent[0]!.data as Hex,
      }).functionName,
    ).toBe('fundReserve');
    await adapter.submit({ kind: 'coverDebt', chainId: 2 }, merchant);
    expect(
      decodeFunctionData({
        abi: abis.IRouter,
        data: state.sent[1]!.data as Hex,
      }).functionName,
    ).toBe('coverDebt');
  });
  test('history pages preserve multiple matches in one block and never scan beyond the bound', async () => {
    const { adapter, state, matchId } = harness();
    state.logs = [
      { block: 5n, index: 2, id: matchId },
      { block: 5n, index: 3, id: hash(2) },
      { block: 30n, index: 1, id: hash(3) },
    ];
    const first = await adapter.history(0, 1);
    expect(first.items.map((item) => item.id)).toEqual([matchId]);
    expect(first.next).toBe(5_000_003);
    const second = await adapter.history(first.next!, 1);
    expect(second.items.map((item) => item.id)).toEqual([hash(2)]);
    expect(second.next).toBe(25_000_000);
    const third = await adapter.history(second.next!, 10);
    expect(third.items.map((item) => item.id)).toEqual([hash(3)]);
    await expect(adapter.history(0, 51)).rejects.toThrow(
      'Invalid history page',
    );
  });
  test('receipt distinguishes mined failure, missing receipt and RPC failure on the selected chain', async () => {
    const { adapter, state } = harness();
    const tx = { chainId: 2, hash: hash(700) };
    expect(await adapter.receipt(tx)).toBe('confirmed');
    state.receipt = 'reverted';
    expect(await adapter.receipt(tx)).toBe('reverted');
    state.receipt = 'missing';
    expect(await adapter.receipt(tx)).toBe('pending');
    state.receipt = 'unavailable';
    expect(await adapter.receipt(tx)).toBe('unavailable');
  });
});
