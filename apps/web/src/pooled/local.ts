import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { formatUsdc } from '@reactive402/shared';
import {
  pooledAbis,
  rpcLogRangeLimit,
  type PooledDeployment,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  fallback,
  formatEther,
  http,
  isAddress,
  isAddressEqual,
  numberToHex,
  type Abi,
  type Address,
  type EIP1193Provider,
  type Hash,
} from 'viem';
import { baseSepolia, reactiveTestnet, unichainSepolia } from 'viem/chains';

export const api = '/api/v02';
const C = pooledAbis.PooledCoordinator;
const R = pooledAbis.PooledRouter;
export const V = pooledAbis.PoolVault;
export const S = pooledAbis.PoolShareRegister;
export const M = pooledAbis.TreasuryMandates;

const chainNames: Record<number, string> = {
  31337: 'Base',
  31338: 'Unichain',
  31339: 'Lasna',
  [baseSepolia.id]: 'Base Sepolia',
  [unichainSepolia.id]: 'Unichain Sepolia',
  [reactiveTestnet.id]: 'Lasna',
};
export function chainName(id: number | string) {
  return chainNames[Number(id)] ?? `Chain ${id}`;
}
const ports: Record<number, number> = { 31337: 9545, 31338: 9546, 31339: 9547 };
const networks = new Map(
  [baseSepolia, unichainSepolia, reactiveTestnet].map((chain) => [
    Number(chain.id),
    chain,
  ]),
);
function walletChain(id: number) {
  const network = networks.get(id);
  if (network) return network;
  if (!ports[id]) throw new Error('Unsupported deployment chain');
  return defineChain({
    id,
    name: `${chainName(id)} local`,
    nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' },
    rpcUrls: { default: { http: [`http://127.0.0.1:${ports[id]}`] } },
  });
}
const testnetHttp = {
  batch: { wait: 25, batchSize: 50 },
  retryCount: 1,
  retryDelay: 500,
  timeout: 10_000,
} as const;
const localHttp = {
  batch: { wait: 20, batchSize: 50 },
  retryCount: 1,
  retryDelay: 400,
  timeout: 10_000,
} as const;

function buildClient(id: number) {
  const network = networks.get(id);
  if (network) {
    const multicall = Boolean(
      network.contracts &&
      'multicall3' in network.contracts &&
      network.contracts.multicall3,
    );
    return createPublicClient({
      chain: walletChain(id),
      ...(multicall ? { batch: { multicall: true } } : {}),
      transport: fallback([
        http(network.rpcUrls.default.http[0]!, testnetHttp),
        http(`${api}/rpc/${id}`, testnetHttp),
      ]),
    });
  }
  return createPublicClient({
    chain: walletChain(id),
    transport: http(`${api}/rpc/${id}`, localHttp),
  });
}

const clients = new Map(
  Object.keys(chainNames)
    .map(Number)
    .map((id) => [id, buildClient(id)]),
);
export function client(id: number) {
  const result = clients.get(id);
  if (!result) throw new Error('Unsupported deployment chain');
  return result;
}

const logHistory = new Map<
  string,
  {
    blockNumber: bigint;
    blockHash: Hash;
    events: readonly unknown[];
  }
>();
const logRanges = new Map<number, bigint>();
const logBackoff = new Map<string, { failures: number; retryAfter: number }>();

function isLogRangeOrBadRequest(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === 'object';
    depth++
  ) {
    const candidate = current as {
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      shortMessage?: unknown;
      details?: unknown;
      cause?: unknown;
    };
    if (candidate.status === 400 || candidate.statusCode === 400) return true;
    for (const field of [
      candidate.details,
      candidate.shortMessage,
      candidate.message,
    ]) {
      if (
        typeof field === 'string' &&
        /block range|too many|limit|400/i.test(field)
      ) {
        return true;
      }
    }
    current = candidate.cause;
  }
  return false;
}

export async function pooledLogs<Event>(
  d: PooledDeployment,
  chainId: number,
  filter: string,
  start: bigint,
  read: (fromBlock: bigint, toBlock: bigint | 'latest') => Promise<Event[]>,
  at?: { number: bigint; hash: Hash },
): Promise<Event[]> {
  if (!networks.has(chainId)) return read(start, at?.number ?? 'latest');
  const key = [d.deploymentId, chainId, filter, start].join(':');
  const previous = logHistory.get(key);
  const backoff = logBackoff.get(key);
  if (backoff && Date.now() < backoff.retryAfter) {
    return (previous?.events ?? []) as Event[];
  }
  const rpc = client(chainId);
  const tip = at ?? (await rpc.getBlock());
  let next = start;
  let events: Event[] = [];
  if (previous && previous.blockNumber <= tip.number) {
    const hash =
      previous.blockNumber === tip.number
        ? tip.hash
        : (await rpc.getBlock({ blockNumber: previous.blockNumber })).hash;
    if (hash === previous.blockHash) {
      next = previous.blockNumber + 1n;
      events = [...previous.events] as Event[];
    }
  }
  if (next > tip.number) {
    logBackoff.delete(key);
    return events;
  }
  while (next <= tip.number) {
    const pageSize = logRanges.get(chainId) ?? 10_000n;
    const end =
      next + pageSize - 1n < tip.number ? next + pageSize - 1n : tip.number;
    try {
      events.push(...(await read(next, end)));
    } catch (error) {
      const limit = rpcLogRangeLimit(error);
      if (limit !== undefined && limit < end - next + 1n) {
        logRanges.set(chainId, limit);
        continue;
      }
      if (isLogRangeOrBadRequest(error) && pageSize > 500n) {
        const smaller = pageSize / 2n < 500n ? 500n : pageSize / 2n;
        logRanges.set(chainId, smaller);
        continue;
      }
      const failures = (logBackoff.get(key)?.failures ?? 0) + 1;
      const delay = Math.min(300_000, 60_000 * 2 ** (failures - 1));
      logBackoff.set(key, { failures, retryAfter: Date.now() + delay });
      throw error;
    }
    next = end + 1n;
  }
  if ((await rpc.getBlock({ blockNumber: tip.number })).hash !== tip.hash)
    throw new Error('Chain history changed during the read. Retry this view.');
  logBackoff.delete(key);
  logHistory.set(key, {
    blockNumber: tip.number,
    blockHash: tip.hash,
    events: [...events],
  });
  return events;
}

export function usd(value: string | bigint | null | undefined) {
  return value === undefined || value === null
    ? 'Unknown'
    : `${formatUsdc(BigInt(value)).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')} USDC`;
}
export function shares(value: bigint) {
  return `${formatUsdc(value).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')} shares`;
}
export function eth(value: string | bigint | null, unit = 'ETH') {
  return value === null ? 'Unknown' : `${formatEther(BigInt(value))} ${unit}`;
}
export function when(value: string | bigint) {
  return new Date(Number(value) * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}
export function short(value: string) {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}
function message(error: unknown) {
  if (error instanceof Error) {
    if (/(rejected|denied|4001)/i.test(error.message))
      return 'Wallet request declined. Review the action and try again.';
    return 'shortMessage' in error && typeof error.shortMessage === 'string'
      ? error.shortMessage
      : error.message;
  }
  return 'Request failed. Try again.';
}
class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function get<T>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const response = await fetch(api + path, {
    method,
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  const data = (await response.json()) as
    | (T & {
        error?: string;
        reason?: string;
      })
    | null;
  if (!response.ok)
    throw new ApiError(
      response.status,
      data?.error ?? data?.reason ?? 'Live data unavailable',
    );
  return data as T;
}
export function isNotFound(error: unknown) {
  return error instanceof ApiError && error.status === 404;
}

const VERIFY_TTL_MS = 300_000;
type CacheEntry<T> = { value: T; expiresAt: number };
const registryCache = new Map<
  string,
  CacheEntry<{
    coord: ReturnType<typeof client>;
    registry: { readonly abi: typeof C; readonly address: Address };
  }>
>();
type RouteResult = {
  rpc: ReturnType<typeof client>;
  route: PooledDeployment['routes'][number];
  router: { readonly abi: typeof R; readonly address: Address };
};
const routerCache = new Map<string, CacheEntry<RouteResult>>();
const routeCache = new Map<string, CacheEntry<RouteResult>>();

function cachedVerify<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  force: boolean,
): T | undefined {
  if (force) return undefined;
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() < entry.expiresAt) return entry.value;
  cache.delete(key);
  return undefined;
}

export async function requireRegistry(d: PooledDeployment, force = false) {
  const key = `${d.deploymentId}:${d.coordinator.chainId}`;
  const cached = cachedVerify(registryCache, key, force);
  if (cached) return cached;
  const coord = client(d.coordinator.chainId);
  const registry = { abi: C, address: d.coordinator.address } as const;
  const [id, release, pool, system] = await Promise.all([
    coord.getChainId(),
    coord.readContract({ ...registry, functionName: 'deploymentId' }),
    coord.readContract({
      ...registry,
      functionName: 'registers',
      args: [d.pool.poolId],
    }),
    coord.readContract({ ...registry, functionName: '_SERVICE_PROVIDER' }),
  ]);
  if (
    id !== d.coordinator.chainId ||
    release !== d.deploymentId ||
    !isAddressEqual(pool, d.pool.shareRegister) ||
    !isAddressEqual(system, d.coordinator.system)
  )
    throw new Error(
      'Live coordinator deployment changed. Reload this workspace.',
    );
  const result = { coord, registry };
  registryCache.set(key, {
    value: result,
    expiresAt: Date.now() + VERIFY_TTL_MS,
  });
  return result;
}
export async function requireRouter(
  d: PooledDeployment,
  id: number,
  force = false,
) {
  const key = `${d.deploymentId}:${id}`;
  const cached = cachedVerify(routerCache, key, force);
  if (cached) return cached;
  const route = d.routes.find((item) => item.chainId === id);
  if (!route) throw new Error('Unsupported payment chain.');
  const rpc = client(id);
  const router = { abi: R, address: route.router } as const;
  const [chainId, release, token, coordinator, proxy] = await Promise.all([
    rpc.getChainId(),
    rpc.readContract({ ...router, functionName: 'deploymentId' }),
    rpc.readContract({ ...router, functionName: 'token' }),
    rpc.readContract({ ...router, functionName: 'coordinator' }),
    rpc.readContract({ ...router, functionName: '_SERVICE_PROVIDER' }),
  ]);
  if (
    chainId !== id ||
    release !== d.deploymentId ||
    !isAddressEqual(token, route.token) ||
    !isAddressEqual(coordinator, d.coordinator.address) ||
    !isAddressEqual(proxy, route.callbackProxy)
  )
    throw new Error('Live payment router changed. Reload this workspace.');
  const result = { rpc, route, router };
  routerCache.set(key, {
    value: result,
    expiresAt: Date.now() + VERIFY_TTL_MS,
  });
  return result;
}

export async function requireRoute(
  d: PooledDeployment,
  id: number,
  force = false,
) {
  const key = `${d.deploymentId}:${id}`;
  const cached = cachedVerify(routeCache, key, force);
  if (cached) return cached;
  const { rpc, route, router } = await requireRouter(d, id, force);
  const [vault, poolId, vaultRouter, vaultToken] = await Promise.all([
    rpc.readContract({
      ...router,
      functionName: 'poolVault',
      args: [d.pool.poolId],
    }),
    rpc.readContract({
      abi: V,
      address: route.poolVault,
      functionName: 'poolId',
    }),
    rpc.readContract({
      abi: V,
      address: route.poolVault,
      functionName: 'router',
    }),
    rpc.readContract({
      abi: V,
      address: route.poolVault,
      functionName: 'token',
    }),
  ]);
  if (
    !isAddressEqual(vault, route.poolVault) ||
    poolId !== d.pool.poolId ||
    !isAddressEqual(vaultRouter, router.address) ||
    !isAddressEqual(vaultToken, route.token)
  )
    throw new Error('Live payment route changed. Reload this workspace.');
  const result = { rpc, route, router };
  routeCache.set(key, {
    value: result,
    expiresAt: Date.now() + VERIFY_TTL_MS,
  });
  return result;
}

type BrowserWallet = Pick<EIP1193Provider, 'request'> &
  Partial<Pick<EIP1193Provider, 'on' | 'removeListener'>>;
const injected = () =>
  (window as Window & { ethereum?: BrowserWallet }).ethereum;
function accountFrom(addresses: readonly string[]) {
  const selected = addresses[0];
  return selected && isAddress(selected) ? selected : undefined;
}

function parseWalletChainId(value: unknown) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^(?:0x[\da-f]+|\d+)$/i.test(value))
  )
    return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function useWallet() {
  const initialIdentity = {
    account: undefined as Address | undefined,
    identity: 0,
  };
  const currentIdentity = useRef(initialIdentity);
  const [{ account, identity }, setIdentity] = useState(initialIdentity);
  const updateAccount = useCallback((addresses: readonly string[]) => {
    const next = accountFrom(addresses);
    const present = currentIdentity.current;
    if (next?.toLowerCase() === present.account?.toLowerCase()) return;
    currentIdentity.current = { account: next, identity: present.identity + 1 };
    setIdentity(currentIdentity.current);
  }, []);
  const [ready, setReady] = useState(() => !injected());
  const [chainId, setChain] = useState<number>();
  const [error, setError] = useState('');
  useEffect(() => {
    const provider = injected();
    if (!provider) return;
    let accountChanged = false;
    let active = true;
    const onAccount = (addresses: readonly string[]) => {
      accountChanged = true;
      updateAccount(addresses);
      setReady(true);
      setError('');
    };
    const onChain = (chain: string) => {
      setChain(parseWalletChainId(chain));
      setError('');
    };
    const disconnect = () => {
      onAccount([]);
      setChain(undefined);
    };
    provider.on?.('accountsChanged', onAccount);
    provider.on?.('chainChanged', onChain);
    provider.on?.('disconnect', disconnect);
    void provider.request({ method: 'eth_accounts' }).then(
      (addresses) => {
        if (active && !accountChanged) onAccount(addresses);
      },
      () => {
        if (active) setReady(true);
      },
    );
    return () => {
      active = false;
      provider.removeListener?.('accountsChanged', onAccount);
      provider.removeListener?.('chainChanged', onChain);
      provider.removeListener?.('disconnect', disconnect);
    };
  }, [updateAccount]);

  useEffect(() => {
    const provider = injected();
    if (!provider || !account || chainId !== undefined) return;
    let active = true;
    let retry: number | undefined;
    const readChain = async () => {
      const value = await provider
        .request({ method: 'eth_chainId' })
        .catch(() => undefined);
      if (!active) return;
      const id = parseWalletChainId(value);
      if (id === undefined) {
        retry = window.setTimeout(() => void readChain(), 2000);
      } else {
        setChain((current) => current ?? id);
      }
    };
    void readChain();
    return () => {
      active = false;
      window.clearTimeout(retry);
    };
  }, [account, chainId]);

  async function connect() {
    const provider = injected();
    if (!provider) {
      setError('Install or unlock an injected browser wallet to connect.');
      return;
    }
    try {
      await provider.request({ method: 'eth_requestAccounts' });
      const addresses = await provider.request({ method: 'eth_accounts' });
      updateAccount(addresses);
      setError(addresses.length ? '' : 'Choose an account in your wallet.');
    } catch (error) {
      setError(message(error));
    }
  }

  async function switchTo(id: number) {
    const provider = injected();
    if (!provider) return;
    const chain = walletChain(id);
    const switchRequest = () =>
      provider.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: numberToHex(id) }],
      });
    try {
      try {
        await switchRequest();
      } catch (error) {
        const candidate = error as {
          code?: number;
          data?: { originalError?: { code?: number } };
        };
        if (
          candidate.code !== 4902 &&
          candidate.data?.originalError?.code !== 4902
        )
          throw error;
        const wallet = createWalletClient({
          transport: custom(provider, { retryCount: 0 }),
        });
        await wallet.addChain({ chain });
        if (
          parseWalletChainId(
            await provider.request({ method: 'eth_chainId' }),
          ) !== id
        )
          await switchRequest();
      }
      setChain(
        parseWalletChainId(await provider.request({ method: 'eth_chainId' })),
      );
      setError('');
    } catch (error) {
      setError(message(error));
    }
  }

  async function signer(id: number, expected: Address) {
    const provider = injected();
    if (!provider) throw new Error('Connect an injected wallet first.');
    const wallet = createWalletClient({
      chain: walletChain(id),
      account: expected,
      transport: custom(provider, { retryCount: 0 }),
    });
    const [addresses, activeChain] = await Promise.all([
      wallet.getAddresses(),
      wallet.getChainId(),
    ]);
    const selected = accountFrom(addresses);
    if (
      identity !== currentIdentity.current.identity ||
      !selected ||
      !isAddressEqual(selected, expected)
    )
      throw new Error(
        'The active wallet changed. Review the action for this account.',
      );
    if (activeChain !== id)
      throw new Error(
        `Switch your wallet to ${chainName(id)} before confirming.`,
      );
    return wallet;
  }
  return {
    account,
    identity,
    ready,
    chainId,
    error,
    connect,
    switchTo,
    signer,
  };
}

export function readInterval(d: PooledDeployment, testnetMs = 30_000): number {
  return d.release === 'local-v02-001' ? 3_000 : testnetMs;
}

export type LocalWallet = ReturnType<typeof useWallet>;
type Load<T> = { key: string; value?: T; error?: string };
export function useRead<T>(
  key: string | undefined,
  load: () => Promise<T>,
  interval = 3_000,
  done?: (value: T) => boolean,
) {
  const loader = useRef(load);
  const isDone = useRef(done);
  useEffect(() => {
    loader.current = load;
    isDone.current = done;
  }, [load, done]);
  const [result, setResult] = useState<Load<T>>();
  const refreshRef = useRef<() => void>(() => undefined);
  const refresh = useCallback(() => refreshRef.current(), []);
  useEffect(() => {
    if (!key) return;
    let disposed = false;
    let timer: number | undefined;
    let loading = false;
    let queued = false;
    let finished = false;
    let lastCompletedAt = 0;

    const isHidden = () => typeof document !== 'undefined' && document.hidden;

    const scheduleTimer = (delay: number) => {
      window.clearTimeout(timer);
      timer = undefined;
      if (disposed || finished || interval <= 0 || isHidden()) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed && !isHidden()) request();
      }, delay);
    };

    const request = () => {
      if (loading) {
        queued = true;
        return;
      }
      loading = true;
      queued = false;
      finished = false;
      window.clearTimeout(timer);
      timer = undefined;
      void loader
        .current()
        .then(
          (value) => {
            finished = Boolean(isDone.current?.(value));
            if (!disposed) setResult({ key, value });
          },
          (error: unknown) => {
            finished = false;
            if (!disposed)
              setResult((prev) => ({
                key,
                ...(prev?.key === key && prev.value !== undefined
                  ? { value: prev.value }
                  : {}),
                error: message(error),
              }));
          },
        )
        .finally(() => {
          loading = false;
          lastCompletedAt = Date.now();
          if (disposed) return;
          if (queued && !finished) request();
          else if (interval > 0 && !finished && !isHidden())
            scheduleTimer(interval);
        });
    };

    const onVisibilityChange = () => {
      if (disposed) return;
      if (isHidden()) {
        window.clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (!finished && interval > 0 && !loading) {
        const elapsed = Date.now() - lastCompletedAt;
        if (elapsed >= interval) {
          request();
        } else {
          scheduleTimer(elapsed < 0 ? interval : interval - elapsed);
        }
      }
    };

    refreshRef.current = request;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    request();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [key, interval]);
  return {
    value: result?.key === key ? result?.value : undefined,
    error: result?.key === key ? result?.error : undefined,
    refresh,
  };
}

export function fresh(view: PooledTreasuryView, error: string | undefined) {
  return (
    !error &&
    BigInt(view.timestamp) + BigInt(view.quoteInputs.freshnessSeconds) >=
      BigInt(Math.floor(Date.now() / 1000))
  );
}
export function requireFresh(
  view: PooledTreasuryView | undefined,
  error: string | undefined,
) {
  if (!view || !fresh(view, error))
    throw new Error(
      'Treasury data is stale. Refresh and review current terms.',
    );
}

type Tx = { chain: number; hash: Hash; label: string };
type TransactionReview = {
  account: Address;
  chain: number;
  effect: string;
  gas: bigint;
};
function pendingTx(storageKey: string | undefined): Tx | undefined {
  if (!storageKey) return;
  try {
    const item = JSON.parse(
      localStorage.getItem(storageKey) ?? 'null',
    ) as Tx | null;
    if (
      item &&
      chainNames[item.chain] &&
      /^0x[0-9a-fA-F]{64}$/.test(item.hash) &&
      typeof item.label === 'string'
    )
      return item;
  } catch {
    /* A private browser may disable storage. */
  }
}

export function useAction(
  d: PooledDeployment,
  account: Address | undefined,
  scope: string,
  refresh: () => void,
) {
  const storageKey =
    account &&
    ['reactive402:tx', d.deploymentId, account.toLowerCase(), scope].join(':');
  const [tx, setTx] = useState(() => pendingTx(storageKey));
  const [submission, setSubmission] = useState<string>();
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [review, setReview] = useState<TransactionReview>();
  const reviewDecision = useRef<(confirmed: boolean) => void>(undefined);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reviewDecision.current?.(false);
    };
  }, []);
  const receipt = useRead(
    tx?.hash,
    async () => {
      try {
        return (
          await client(tx!.chain).getTransactionReceipt({ hash: tx!.hash })
        ).status;
      } catch (error) {
        if (
          error instanceof Error &&
          error.name === 'TransactionReceiptNotFoundError'
        )
          return 'pending';
        throw error;
      }
    },
    1500,
    (status) => status === 'success' || status === 'reverted',
  );
  const refreshAfterReceipt = useEffectEvent(refresh);
  useEffect(() => {
    if (receipt.value === 'success' || receipt.value === 'reverted')
      refreshAfterReceipt();
  }, [receipt.value]);

  async function run(
    label: string,
    chain: number,
    submit: () => Promise<Hash | void>,
  ) {
    if (
      inFlight.current ||
      (tx && receipt.value !== 'success' && receipt.value !== 'reverted')
    )
      return;
    inFlight.current = true;
    setSubmission(label);
    setError('');
    setSuccess('');
    try {
      const hash = await submit();
      if (hash) {
        const next = { chain, hash, label };
        if (storageKey) {
          try {
            localStorage.setItem(storageKey, JSON.stringify(next));
          } catch {
            /* On-chain receipt is still retrievable. */
          }
        }
        setTx(next);
      } else {
        setSuccess(label);
        refresh();
      }
    } catch (error) {
      setError(message(error));
      refresh();
    } finally {
      inFlight.current = false;
      setSubmission(undefined);
    }
  }

  function decide(confirmed: boolean) {
    reviewDecision.current?.(confirmed);
    reviewDecision.current = undefined;
    setReview(undefined);
  }

  async function send(
    wallet: LocalWallet,
    chain: number,
    signer: Address,
    call: {
      address: Address;
      abi: Abi;
      functionName: string;
      args?: readonly unknown[] | undefined;
      value?: bigint | undefined;
    },
    effect: string,
    validate?: () => Promise<void>,
  ) {
    const rpc = client(chain);
    const transaction = {
      account: signer,
      to: call.address,
      data: encodeFunctionData(call),
      ...(call.value !== undefined && { value: call.value }),
    };
    const estimated = await rpc.estimateGas(transaction);
    const gas = chain === reactiveTestnet.id ? estimated + 600_000n : estimated;
    if (!mounted.current) throw new Error('Transaction review cancelled.');
    const confirmed = await new Promise<boolean>((resolve) => {
      reviewDecision.current = resolve;
      setReview({ account: signer, chain, effect, gas });
    });
    if (!confirmed) throw new Error('Transaction review cancelled.');
    await validate?.();
    if (!mounted.current) throw new Error('Transaction review cancelled.');
    const activeWallet = await wallet.signer(chain, signer);
    return activeWallet.sendTransaction({ ...transaction, gas });
  }

  return {
    run,
    send,
    review,
    decide,
    error,
    success,
    submission,
    busy:
      submission !== undefined ||
      Boolean(
        tx && receipt.value !== 'success' && receipt.value !== 'reverted',
      ),
    tx,
    receipt: receipt.value,
    receiptError: receipt.error,
    retry: receipt.refresh,
  };
}
export type ActionState = ReturnType<typeof useAction>;
