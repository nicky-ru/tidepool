import {
  encodeFunctionData,
  getAbiItem,
  isAddress,
  numberToHex,
  zeroAddress,
  zeroHash,
  TransactionReceiptNotFoundError,
  type Address,
  type ContractFunctionReturnType,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { abis } from './abis.js';
import {
  validatePolicy,
  type ChainBalances,
  type ChainConfig,
  type LegStateName,
  type MatchState,
  type MatchView,
  type Observed,
  type Readiness,
  type TransactionRef,
  type TreasuryAction,
  type TreasuryAdapter,
  type TreasuryConfig,
  type TreasurySnapshot,
} from './protocol.js';

/** Verified static metadata. Custody/deployment identities come from coordinator reads. */
export type StaticChainMetadata = Pick<
  ChainConfig,
  | 'chainId'
  | 'name'
  | 'network'
  | 'token'
  | 'decimals'
  | 'tokenName'
  | 'tokenVersion'
  | 'callbackProxy'
  | 'explorer'
  | 'startBlock'
>;
export interface ViemTreasuryAdapterOptions {
  coordinator: { chainId: number; address: Address; startBlock: bigint };
  chains: readonly StaticChainMetadata[];
  clients: ReadonlyMap<number, PublicClient>;
  /** Invoked only for an explicit submit. Must select the requested wallet network. */
  wallet: (chainId: number, account: Address) => Promise<WalletClient>;
  now?: () => number;
  historyBlockSpan?: bigint;
  feeReader?: (
    chainId: number,
    target: Address,
    client: PublicClient,
    blockNumber: bigint,
  ) => Promise<{ nativeBalance: bigint; reserve: bigint; debt: bigint }>;
}
type ChainView = ContractFunctionReturnType<
  typeof abis.ICoordinator,
  'view',
  'chainView'
>;
type StoredMatch = ContractFunctionReturnType<
  typeof abis.ICoordinator,
  'view',
  'getMatch'
>;
interface Context {
  config: TreasuryConfig;
  views: readonly ChainView[];
  active: Hex;
  blockNumber: bigint;
  timestamp: bigint;
}
const readiness: readonly Readiness[] = [
  'UNREGISTERED',
  'SUBSCRIBING',
  'INITIALIZING',
  'READY',
  'NEEDS_RECONCILIATION',
];
const states: readonly (MatchState | null)[] = [
  null,
  'PREPARING',
  'COMMITTED',
  'CANCELLING',
  'COMPLETED',
  'CANCELLED',
];
const decisions = ['NONE', 'COMMIT', 'CANCEL'] as const;
const legs: readonly LegStateName[] = [
  'UNKNOWN',
  'PREPARED',
  'REJECTED',
  'CANCELLED',
  'COMMITTED_UNPAID',
  'PAID',
];
const cursorStride = 1_000_000n;
const maximumHistoryEvents = 2_000;
const known = <T>(value: T): Observed<T> => ({ kind: 'known', value });
const unavailable = <T>(reason: string): Observed<T> => ({
  kind: 'unavailable',
  reason,
});
const equalAddress = (a: Address, b: Address) =>
  a.toLowerCase() === b.toLowerCase();
function chainNumber(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error('Unsupported chain ID');
  return n;
}
function enumValue<T>(values: readonly T[], index: number, name: string): T {
  const value = values[index];
  if (value === undefined) throw new Error(`Invalid ${name}`);
  return value;
}
function requireAddress(address: Address, label: string): void {
  if (!isAddress(address) || equalAddress(address, zeroAddress))
    throw new Error(`Invalid ${label}`);
}
function matchView(id: Hex, stored: StoredMatch, timestamp: bigint): MatchView {
  const [terms, stateIndex, decisionIndex, sourceIndex, destinationIndex] =
    stored;
  const state = enumValue(states, stateIndex, 'match state');
  if (state === null) throw new Error('Unknown match');
  const source = enumValue(legs, sourceIndex, 'source leg');
  const destination = enumValue(legs, destinationIndex, 'destination leg');
  return {
    id,
    terms,
    state,
    decision: enumValue(decisions, decisionIndex, 'decision'),
    source,
    destination,
    // A display heuristic only: no expiry/refund is inferred after commitment.
    stalled:
      state === 'COMMITTED' &&
      (source !== 'PAID' || destination !== 'PAID') &&
      timestamp >= terms.deadline,
    transactions: [],
  };
}

/** No RPC, wallet discovery, or transaction work occurs until a method is called. */
export function createViemTreasuryAdapter(
  options: ViemTreasuryAdapterOptions,
): TreasuryAdapter {
  requireAddress(options.coordinator.address, 'coordinator');
  const coordinatorId = chainNumber(BigInt(options.coordinator.chainId));
  if (options.coordinator.startBlock < 0n)
    throw new Error('Invalid deployment start block');
  const metadata = new Map(
    options.chains.map((chain) => [chain.chainId, chain]),
  );
  if (metadata.size !== options.chains.length || metadata.size > 8)
    throw new Error('Duplicate or excessive chain metadata');
  for (const chain of options.chains) {
    chainNumber(BigInt(chain.chainId));
    if (
      chain.network !== `eip155:${chain.chainId}` ||
      chain.decimals !== 6 ||
      chain.startBlock < 0n ||
      !chain.tokenName ||
      !chain.tokenVersion
    )
      throw new Error('Invalid static chain metadata');
    requireAddress(chain.token, 'canonical token');
    requireAddress(chain.callbackProxy, 'callback proxy');
  }
  const now = options.now ?? Date.now;
  const span = options.historyBlockSpan ?? 1_000n;
  if (span < 1n || span > 10_000n)
    throw new Error('History block span must be 1–10000');
  function clientFor(chainId: number): PublicClient {
    const client = options.clients.get(chainId);
    if (!client) throw new Error(`No client for chain ${chainId}`);
    if (client.chain && client.chain.id !== chainId)
      throw new Error('RPC client chain mismatch');
    return client;
  }
  async function checkedClient(chainId: number): Promise<PublicClient> {
    const client = clientFor(chainId);
    if ((await client.getChainId()) !== chainId)
      throw new Error('RPC chain mismatch');
    return client;
  }
  async function context(): Promise<Context> {
    const fetchedAt = now();
    if (!Number.isFinite(fetchedAt)) throw new Error('Invalid adapter clock');
    const client = await checkedClient(coordinatorId);
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const base = {
      address: options.coordinator.address,
      abi: abis.ICoordinator,
      blockNumber,
    } as const;
    const [configuration, participants, ids, active, block] = await Promise.all(
      [
        client.readContract({ ...base, functionName: 'configuration' }),
        client.readContract({ ...base, functionName: 'participants' }),
        client.readContract({ ...base, functionName: 'chainIds' }),
        client.readContract({ ...base, functionName: 'activeMatch' }),
        client.getBlock({ blockNumber }),
      ],
    );
    if (ids.length > 8 || new Set(ids).size !== ids.length)
      throw new Error('Invalid coordinator registry');
    const views = await Promise.all(
      ids.map((chainId) =>
        client.readContract({
          ...base,
          functionName: 'chainView',
          args: [chainId],
        }),
      ),
    );
    const chains = views.map((view, index): ChainConfig => {
      const chainId = chainNumber(view.chainId);
      if (view.chainId !== ids[index])
        throw new Error('Registry identity mismatch');
      const chain = metadata.get(chainId);
      if (!chain || !equalAddress(chain.token, view.token))
        throw new Error('Canonical token metadata mismatch');
      requireAddress(view.router, 'registered router');
      const status = enumValue(readiness, view.readiness, 'readiness');
      if (status === 'READY') {
        requireAddress(view.merchantVault, 'merchant vault');
        requireAddress(view.makerVault, 'maker vault');
      }
      return {
        ...chain,
        router: view.router,
        merchantVault: view.merchantVault,
        makerVault: view.makerVault,
        readiness: status,
        acceptedForPayments: view.accepted,
        enabledForSweep: view.sweepEnabled,
      };
    });
    const [revision, paused, preferred, gross, threshold] = configuration;
    const [merchant, maker, operator] = participants;
    for (const role of [merchant, maker, operator])
      requireAddress(role, 'participant');
    if (equalAddress(merchant, maker))
      throw new Error('Invalid participant roles');
    // A newly deployed, paused coordinator may have preferred=0 before onboarding.
    const preferredChainId = preferred === 0n ? 0 : chainNumber(preferred);
    return {
      config: {
        revision,
        fetchedAt,
        paused,
        preferredChainId,
        gross,
        threshold,
        merchant,
        maker,
        operator,
        coordinator: options.coordinator.address,
        coordinatorChainId: coordinatorId,
        chains,
      },
      views,
      active,
      blockNumber,
      timestamp: block.timestamp,
    };
  }
  async function readMatch(id: Hex, ctx: Context): Promise<MatchView> {
    const client = clientFor(coordinatorId);
    const stored = await client.readContract({
      address: options.coordinator.address,
      abi: abis.ICoordinator,
      functionName: 'getMatch',
      args: [id],
      blockNumber: ctx.blockNumber,
    });
    return matchView(id, stored, ctx.timestamp);
  }
  async function readBalances(view: ChainView): Promise<ChainBalances> {
    const chainId = chainNumber(view.chainId);
    const result: ChainBalances = {
      chainId,
      merchant: unavailable('Vault inventory not read'),
      maker: unavailable('Vault inventory not read'),
      // Coordinator-known locks are distinct from locally read actual reservations.
      merchantReserved: view.merchantReserved,
      makerReserved: view.makerReserved,
      observedMerchant:
        view.readiness >= 3
          ? known(view.merchantBalance)
          : { kind: 'pending', reason: 'Accounting baseline not initialized' },
      observedMaker:
        view.readiness >= 3
          ? known(view.makerBalance)
          : { kind: 'pending', reason: 'Accounting baseline not initialized' },
      actualMerchantReserved: unavailable('Vault reservation not read'),
      actualMakerReserved: unavailable('Vault reservation not read'),
      native: unavailable('Router native balance unavailable'),
      feeReserve: unavailable('Provider reserve unavailable'),
      debt: unavailable('Provider debt unavailable'),
    };
    let client: PublicClient;
    let blockNumber: bigint;
    try {
      client = await checkedClient(chainId);
      blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    } catch {
      return result;
    }
    async function vault(address: Address) {
      if (equalAddress(address, zeroAddress)) return null;
      const [free, reserved] = await Promise.all([
        client.readContract({
          address,
          abi: abis.IVault,
          functionName: 'freeBalance',
          blockNumber,
        }),
        client.readContract({
          address,
          abi: abis.IVault,
          functionName: 'reserved',
          blockNumber,
        }),
      ]);
      return { total: free + reserved, reserved };
    }
    const reads = await Promise.allSettled([
      vault(view.merchantVault),
      vault(view.makerVault),
      client.getBalance({ address: view.router, blockNumber }),
      options.feeReader
        ? options.feeReader(chainId, view.router, client, blockNumber)
        : client
            .readContract({
              address: view.router,
              abi: abis.IFunding,
              functionName: 'fundingStatus',
              blockNumber,
            })
            .then(([nativeBalance, reserve, debt]) => ({
              nativeBalance,
              reserve,
              debt,
            })),
    ]);
    const [merchant, maker, native, funding] = reads;
    if (merchant.status === 'fulfilled' && merchant.value) {
      result.merchant = known(merchant.value.total);
      result.actualMerchantReserved = known(merchant.value.reserved);
    } else if (equalAddress(view.merchantVault, zeroAddress)) {
      result.merchant = {
        kind: 'pending',
        reason: 'Merchant vault not created',
      };
      result.actualMerchantReserved = {
        kind: 'pending',
        reason: 'Merchant vault not created',
      };
    }
    if (maker.status === 'fulfilled' && maker.value) {
      result.maker = known(maker.value.total);
      result.actualMakerReserved = known(maker.value.reserved);
    } else if (equalAddress(view.makerVault, zeroAddress)) {
      result.maker = { kind: 'pending', reason: 'Maker vault not created' };
      result.actualMakerReserved = {
        kind: 'pending',
        reason: 'Maker vault not created',
      };
    }
    if (native.status === 'fulfilled') result.native = known(native.value);
    if (funding.status === 'fulfilled') {
      result.feeReserve = known(funding.value.reserve);
      result.debt = known(funding.value.debt);
    }
    return result;
  }
  function encodeCursor(block: bigint, logIndex = 0n): number {
    const encoded =
      (block - options.coordinator.startBlock) * cursorStride + logIndex;
    const value = Number(encoded);
    if (encoded < 0n || !Number.isSafeInteger(value))
      throw new Error('History cursor out of range');
    return value;
  }
  async function historyPage(cursor: number, limit: number, ctx: Context) {
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    )
      throw new Error('Invalid history page');
    const value = BigInt(cursor);
    const fromBlock = options.coordinator.startBlock + value / cursorStride;
    const minimumLogIndex = value % cursorStride;
    if (fromBlock > ctx.blockNumber) return { items: [], next: null };
    const end = fromBlock + span - 1n;
    const toBlock = end < ctx.blockNumber ? end : ctx.blockNumber;
    const logs = await clientFor(coordinatorId).getLogs({
      address: options.coordinator.address,
      event: getAbiItem({ abi: abis.ICoordinator, name: 'MatchOpened' }),
      fromBlock,
      toBlock,
      strict: true,
    });
    if (logs.length > maximumHistoryEvents)
      throw new Error('History window too dense; use a smaller block span');
    const filtered = logs.filter((log) => {
      if (log.blockNumber === null || log.logIndex === null || log.removed)
        throw new Error('Noncanonical history log');
      if (BigInt(log.logIndex) >= cursorStride - 1n)
        throw new Error('History log index out of range');
      return (
        log.blockNumber > fromBlock || BigInt(log.logIndex) >= minimumLogIndex
      );
    });
    filtered.sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    const selected = filtered.slice(0, limit);
    const items = await Promise.all(
      selected.map(async (log) => {
        const item = await readMatch(log.args.matchId, ctx);
        if (log.transactionHash)
          item.transactions.push({
            chainId: coordinatorId,
            hash: log.transactionHash,
            phase: 'opened',
          });
        return item;
      }),
    );
    const last = selected.at(-1);
    const next =
      filtered.length > selected.length && last
        ? encodeCursor(last.blockNumber, BigInt(last.logIndex) + 1n)
        : toBlock < ctx.blockNumber
          ? encodeCursor(toBlock + 1n)
          : null;
    return { items, next };
  }
  async function read(): Promise<TreasurySnapshot> {
    const ctx = await context();
    const [balances, current] = await Promise.all([
      Promise.all(ctx.views.map(readBalances)),
      ctx.active === zeroHash
        ? Promise.resolve(null)
        : readMatch(ctx.active, ctx),
    ]);
    const recentStart =
      ctx.blockNumber >= span ? ctx.blockNumber - span + 1n : 0n;
    const start =
      recentStart > options.coordinator.startBlock
        ? recentStart
        : options.coordinator.startBlock;
    let history: MatchView[] = [];
    let historyStatus: Observed<'recent-window'> = unavailable(
      'Recent history unavailable',
    );
    try {
      const page = await historyPage(encodeCursor(start), 50, ctx);
      history = page.items;
      historyStatus = known('recent-window');
    } catch {
      // Keep treasury/configuration available while explicitly marking the failed section.
    }
    return {
      config: ctx.config,
      balances,
      current,
      history,
      historyStatus,
      mode: 'live',
    };
  }
  async function submit(
    action: TreasuryAction,
    account: Address,
  ): Promise<TransactionRef> {
    requireAddress(account, 'wallet account');
    const ctx = await context();
    const config = ctx.config;
    const merchant = equalAddress(account, config.merchant);
    const maker = equalAddress(account, config.maker);
    const participant =
      merchant || maker || equalAddress(account, config.operator);
    const localChain =
      'chainId' in action
        ? config.chains.find((chain) => chain.chainId === action.chainId)
        : undefined;
    let chainId = coordinatorId;
    let to = options.coordinator.address;
    let data: Hex;
    let value = 0n;
    if (action.kind === 'fundFees') {
      if (action.chainId !== coordinatorId && !localChain)
        throw new Error('Unknown chain');
      if (action.amount <= 0n || action.amount >= 2n ** 256n)
        throw new Error('Invalid funding amount');
      chainId = action.chainId;
      to = localChain?.router ?? options.coordinator.address;
      value = action.amount;
      data = encodeFunctionData({
        abi: abis.IFunding,
        functionName: 'fundReserve',
      });
    } else {
      if (!participant) throw new Error('Admitted participant required');
      switch (action.kind) {
        case 'pause':
        case 'resume':
          if (!merchant) throw new Error('Merchant required');
          data = encodeFunctionData({
            abi: abis.ICoordinator,
            functionName: 'setPaused',
            args: [action.kind === 'pause'],
          });
          break;
        case 'configure': {
          if (!merchant || !config.paused || ctx.active !== zeroHash)
            throw new Error('Pause and resolve match before configuring');
          validatePolicy(action.gross, action.threshold);
          const ids = new Set(config.chains.map((chain) => chain.chainId));
          if (!ids.has(action.preferredChainId))
            throw new Error('Unknown preferred chain');
          for (const selected of [action.accepted, action.sweepEnabled]) {
            if (
              new Set(selected).size !== selected.length ||
              selected.some((id) => !ids.has(id))
            )
              throw new Error('Invalid configured chain list');
          }
          data = encodeFunctionData({
            abi: abis.ICoordinator,
            functionName: 'configure',
            args: [
              BigInt(action.preferredChainId),
              action.gross,
              action.threshold,
              action.accepted.map(BigInt),
              action.sweepEnabled.map(BigInt),
            ],
          });
          break;
        }
        case 'reconcile':
          if (!localChain) throw new Error('Unknown chain');
          data = encodeFunctionData({
            abi: abis.ICoordinator,
            functionName: 'reconcile',
            args: [BigInt(action.chainId)],
          });
          break;
        case 'expire': {
          if (ctx.active === zeroHash) throw new Error('No active match');
          const active = await readMatch(ctx.active, ctx);
          if (
            active.decision !== 'NONE' ||
            ctx.timestamp < active.terms.deadline
          )
            throw new Error('Only an expired undecided match can cancel');
          data = encodeFunctionData({
            abi: abis.ICoordinator,
            functionName: 'expire',
          });
          break;
        }
        case 'retryDecision':
        case 'requestStatus':
          if (ctx.active === zeroHash) throw new Error('No active match');
          data = encodeFunctionData({
            abi: abis.ICoordinator,
            functionName: action.kind,
          });
          break;
        case 'coverDebt':
          if (action.chainId === coordinatorId)
            data = encodeFunctionData({
              abi: abis.ICoordinator,
              functionName: 'coverDebt',
            });
          else {
            if (!localChain) throw new Error('Unknown chain');
            chainId = action.chainId;
            to = localChain.router;
            data = encodeFunctionData({
              abi: abis.IRouter,
              functionName: 'coverDebt',
            });
          }
          break;
        case 'createVault':
          if (!localChain || (!merchant && !maker))
            throw new Error('Vault owner and known chain required');
          chainId = action.chainId;
          to = localChain.router;
          data = encodeFunctionData({
            abi: abis.IRouter,
            functionName: 'createVault',
          });
          break;
        case 'claim':
          if (!localChain) throw new Error('Unknown chain');
          chainId = action.chainId;
          to = localChain.router;
          data = encodeFunctionData({
            abi: abis.IRouter,
            functionName: 'claim',
            args: [action.matchId],
          });
          break;
        case 'withdraw':
          if (!localChain || (!merchant && !maker) || action.amount <= 0n)
            throw new Error('Vault owner and positive withdrawal required');
          requireAddress(action.recipient, 'withdrawal recipient');
          chainId = action.chainId;
          to = merchant ? localChain.merchantVault : localChain.makerVault;
          data = encodeFunctionData({
            abi: abis.IVault,
            functionName: 'withdraw',
            args: [action.recipient, action.amount],
          });
          break;
      }
    }
    const wallet = await options.wallet(chainId, account);
    if ((await wallet.getChainId()) !== chainId || wallet.chain?.id !== chainId)
      throw new Error('Wallet network switch required');
    if (!(await wallet.getAddresses()).some((a) => equalAddress(a, account)))
      throw new Error('Requested wallet account unavailable');
    const request = {
      from: account,
      to,
      data,
      value: numberToHex(value),
      chainId: numberToHex(chainId),
    };
    const hash = await wallet.request({
      method: 'eth_sendTransaction',
      params: [request],
    });
    return { chainId, hash };
  }
  return {
    read,
    submit,
    history: async (cursor, limit) =>
      historyPage(cursor, limit, await context()),
    receipt: async (tx) => {
      try {
        const result = await (
          await checkedClient(tx.chainId)
        ).getTransactionReceipt({ hash: tx.hash });
        return result.status === 'success' ? 'confirmed' : 'reverted';
      } catch (error) {
        return error instanceof TransactionReceiptNotFoundError
          ? 'pending'
          : 'unavailable';
      }
    },
  };
}
