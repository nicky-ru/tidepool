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
  type PooledDeployment,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  formatEther,
  http,
  isAddress,
  isAddressEqual,
  numberToHex,
  type Address,
  type EIP1193Provider,
  type Hash,
} from 'viem';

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
};
export function chainName(id: number | string) {
  return chainNames[Number(id)] ?? `Chain ${id}`;
}
const ports: Record<number, number> = { 31337: 9545, 31338: 9546, 31339: 9547 };
function localChain(id: number) {
  return defineChain({
    id,
    name: `${chainName(id)} local`,
    nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' },
    rpcUrls: { default: { http: [`http://127.0.0.1:${ports[id]}`] } },
  });
}
const clients = new Map(
  Object.keys(chainNames)
    .map(Number)
    .map((id) => [
      id,
      createPublicClient({
        chain: localChain(id),
        transport: http(`${api}/rpc/${id}`, { retryCount: 0, timeout: 10_000 }),
      }),
    ]),
);
export function client(id: number) {
  const result = clients.get(id);
  if (!result) throw new Error('Unsupported deployment chain');
  return result;
}

export function usd(value: string | bigint | null | undefined) {
  return value === undefined || value === null
    ? 'Unknown'
    : `${formatUsdc(BigInt(value)).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')} USDC`;
}
export function shares(value: bigint) {
  return `${formatUsdc(value).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')} shares`;
}
export function eth(value: string | bigint | null) {
  return value === null ? 'Unknown' : `${formatEther(BigInt(value))} ETH`;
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
  const data = (await response.json()) as T & {
    error?: string;
    reason?: string;
  };
  if (!response.ok)
    throw new ApiError(
      response.status,
      data.error ?? data.reason ?? 'Local live data unavailable',
    );
  return data;
}
export function isNotFound(error: unknown) {
  return error instanceof ApiError && error.status === 404;
}

export async function requireRegistry(d: PooledDeployment) {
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
  return { coord, registry };
}
export async function requireRoute(d: PooledDeployment, id: number) {
  const route = d.routes.find((item) => item.chainId === id);
  if (!route) throw new Error('Unsupported payment chain.');
  const rpc = client(id);
  const router = { abi: R, address: route.router } as const;
  const [
    chainId,
    release,
    vault,
    token,
    coordinator,
    proxy,
    poolId,
    vaultRouter,
    vaultToken,
  ] = await Promise.all([
    rpc.getChainId(),
    rpc.readContract({ ...router, functionName: 'deploymentId' }),
    rpc.readContract({
      ...router,
      functionName: 'poolVault',
      args: [d.pool.poolId],
    }),
    rpc.readContract({ ...router, functionName: 'token' }),
    rpc.readContract({ ...router, functionName: 'coordinator' }),
    rpc.readContract({ ...router, functionName: '_SERVICE_PROVIDER' }),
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
    chainId !== id ||
    release !== d.deploymentId ||
    !isAddressEqual(vault, route.poolVault) ||
    !isAddressEqual(token, route.token) ||
    !isAddressEqual(coordinator, d.coordinator.address) ||
    !isAddressEqual(proxy, route.callbackProxy) ||
    poolId !== d.pool.poolId ||
    !isAddressEqual(vaultRouter, router.address) ||
    !isAddressEqual(vaultToken, route.token)
  )
    throw new Error('Live payment route changed. Reload this workspace.');
  return { rpc, route, router };
}

type BrowserWallet = Pick<EIP1193Provider, 'request'> &
  Partial<Pick<EIP1193Provider, 'on' | 'removeListener'>>;
const injected = () =>
  (window as Window & { ethereum?: BrowserWallet }).ethereum;
function accountFrom(addresses: readonly string[]) {
  const selected = addresses[0];
  return selected && isAddress(selected) ? selected : undefined;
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
    let chainChanged = false;
    let active = true;
    const onAccount = (addresses: readonly string[]) => {
      accountChanged = true;
      updateAccount(addresses);
      setReady(true);
      setError('');
    };
    const onChain = (chain: string) => {
      chainChanged = true;
      setChain(Number(chain));
      setError('');
    };
    const disconnect = () => onAccount([]);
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
    void provider.request({ method: 'eth_chainId' }).then(
      (chain) => {
        if (active && !chainChanged) onChain(chain);
      },
      () => undefined,
    );
    return () => {
      active = false;
      provider.removeListener?.('accountsChanged', onAccount);
      provider.removeListener?.('chainChanged', onChain);
      provider.removeListener?.('disconnect', disconnect);
    };
  }, [updateAccount]);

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
      setChain(Number(await provider.request({ method: 'eth_chainId' })));
      setError(addresses.length ? '' : 'Choose an account in your wallet.');
    } catch (error) {
      setError(message(error));
    }
  }

  async function switchTo(id: number) {
    const provider = injected();
    if (!provider) return;
    const chain = localChain(id);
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
        if (Number(await provider.request({ method: 'eth_chainId' })) !== id)
          await switchRequest();
      }
      setChain(Number(await provider.request({ method: 'eth_chainId' })));
      setError('');
    } catch (error) {
      setError(message(error));
    }
  }

  async function signer(id: number, expected: Address) {
    const provider = injected();
    if (!provider) throw new Error('Connect an injected wallet first.');
    const wallet = createWalletClient({
      chain: localChain(id),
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

export type LocalWallet = ReturnType<typeof useWallet>;
type Load<T> = { key: string; value?: T; error?: string };
export function useRead<T>(
  key: string | undefined,
  load: () => Promise<T>,
  interval = 3000,
) {
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  }, [load]);
  const [result, setResult] = useState<Load<T>>();
  const refreshRef = useRef<() => void>(() => undefined);
  const refresh = useCallback(() => refreshRef.current(), []);
  useEffect(() => {
    if (!key) return;
    let disposed = false;
    let timer: number | undefined;
    let loading = false;
    const request = () => {
      if (loading) return;
      loading = true;
      window.clearTimeout(timer);
      void loader
        .current()
        .then(
          (value) => {
            if (!disposed) setResult({ key, value });
          },
          (error: unknown) => {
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
          if (!disposed && interval)
            timer = window.setTimeout(request, interval);
        });
    };
    refreshRef.current = request;
    request();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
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

  return {
    run,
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
