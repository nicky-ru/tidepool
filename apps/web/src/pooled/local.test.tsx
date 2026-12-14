// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Hash } from 'viem';
import { baseSepolia, unichainSepolia } from 'viem/chains';
import { pooledTestnetDeployment } from '@reactive402/shared/pooled';
import {
  client,
  pooledLogs,
  readInterval,
  requireRegistry,
  requireRoute,
  useRead,
} from './local.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: hidden,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setDocumentHidden(false);
  document.body.innerHTML = '';
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useRead', () => {
  it('stops polling once done returns true', async () => {
    vi.useFakeTimers();
    const responses = ['pending', 'success', 'pending'];
    const load = vi.fn(async () => responses.shift() ?? 'pending');
    let latest: ReturnType<typeof useRead<string>> | undefined;

    function Probe() {
      latest = useRead(
        'tx:0x1',
        load,
        1500,
        (status) => status === 'success' || status === 'reverted',
      );
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(latest?.value).toBe('pending');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest?.value).toBe('success');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest?.value).toBe('success');

    await act(async () => {
      root.unmount();
    });
  });

  it('runs a queued refresh immediately after an in-flight read settles', async () => {
    vi.useFakeTimers();
    const first = deferred<string>();
    const second = deferred<string>();
    const load = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    let latest: ReturnType<typeof useRead<string>> | undefined;

    function Probe() {
      latest = useRead('pool:1', load, 3000);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Trigger refresh while the first read is still in flight.
    act(() => {
      latest?.refresh();
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.reject(new Error('RPC unavailable'));
      await Promise.resolve();
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve('ok');
      await Promise.resolve();
    });
    expect(latest?.value).toBe('ok');
    expect(latest?.error).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('pauses polling while document.hidden is true and resumes on visibilitychange', async () => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    let count = 0;
    const load = vi.fn(async () => `v${++count}`);
    let latest: ReturnType<typeof useRead<string>> | undefined;

    function Probe() {
      latest = useRead('vis:1', load, 3000);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(latest?.value).toBe('v1');

    // Hide tab: pending timer should be cleared and no polls should run.
    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Show tab after >= interval: refreshes immediately.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest?.value).toBe('v2');

    // Hide again, then show before interval elapses: waits for remaining time.
    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999);
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(load).toHaveBeenCalledTimes(3);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('readInterval', () => {
  it('returns 3_000 for local-v02-001 and 30_000 or custom for testnet releases', () => {
    const localDeployment = {
      ...pooledTestnetDeployment,
      release: 'local-v02-001' as const,
    };
    expect(readInterval(localDeployment)).toBe(3_000);
    expect(readInterval(localDeployment, 60_000)).toBe(3_000);
    expect(readInterval(pooledTestnetDeployment)).toBe(30_000);
    expect(readInterval(pooledTestnetDeployment, 60_000)).toBe(60_000);
  });
});

describe('pooledLogs', () => {
  it('halves pageSize on 400/range error and succeeds with smaller chunks', async () => {
    const tipHash = `0x${'11'.repeat(32)}` as Hash;
    vi.spyOn(client(baseSepolia.id), 'getBlock').mockResolvedValue({
      number: 10_000n,
      hash: tipHash,
    } as never);

    const read = vi
      .fn<
        (fromBlock: bigint, toBlock: bigint | 'latest') => Promise<string[]>
      >()
      .mockRejectedValueOnce(
        Object.assign(new Error('HTTP request failed'), { status: 400 }),
      )
      .mockResolvedValueOnce(['a'])
      .mockResolvedValueOnce(['b']);

    const events = await pooledLogs(
      pooledTestnetDeployment,
      baseSepolia.id,
      'halve-test',
      1n,
      read,
      { number: 10_000n, hash: tipHash },
    );

    expect(events).toEqual(['a', 'b']);
    expect(read.mock.calls).toEqual([
      [1n, 10_000n],
      [1n, 5_000n],
      [5_001n, 10_000n],
    ]);
  });

  it('backs off on persistent 400/range failure instead of looping', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const tipHash = `0x${'22'.repeat(32)}` as Hash;
    vi.spyOn(client(unichainSepolia.id), 'getBlock').mockResolvedValue({
      number: 1_000n,
      hash: tipHash,
    } as never);

    const badRequest = Object.assign(new Error('HTTP 400 Bad Request'), {
      status: 400,
    });
    const read = vi
      .fn<
        (fromBlock: bigint, toBlock: bigint | 'latest') => Promise<string[]>
      >()
      .mockRejectedValue(badRequest);

    await expect(
      pooledLogs(
        pooledTestnetDeployment,
        unichainSepolia.id,
        'backoff-test',
        1n,
        read,
        { number: 1_000n, hash: tipHash },
      ),
    ).rejects.toThrow('HTTP 400 Bad Request');

    // Halves 10_000 -> 5_000 -> 2_500 -> 1_250 -> 625 -> 500, then fails at 500.
    expect(read).toHaveBeenCalledTimes(6);

    // Subsequent read during backoff returns immediately without hitting RPC.
    const cached = await pooledLogs(
      pooledTestnetDeployment,
      unichainSepolia.id,
      'backoff-test',
      1n,
      read,
      { number: 1_000n, hash: tipHash },
    );
    expect(cached).toEqual([]);
    expect(read).toHaveBeenCalledTimes(6);

    // Once backoff expires, retries using the reduced 500-block pageSize and clears backoff on success.
    vi.advanceTimersByTime(60_000);
    read.mockReset();
    read.mockResolvedValueOnce(['e1']).mockResolvedValueOnce(['e2']);

    const recovered = await pooledLogs(
      pooledTestnetDeployment,
      unichainSepolia.id,
      'backoff-test',
      1n,
      read,
      { number: 1_000n, hash: tipHash },
    );
    expect(recovered).toEqual(['e1', 'e2']);
    expect(read.mock.calls).toEqual([
      [1n, 500n],
      [501n, 1_000n],
    ]);
  });
});

describe('verification caching', () => {
  it('caches requireRegistry and requireRoute for 5 minutes unless forced', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);

    const coord = client(pooledTestnetDeployment.coordinator.chainId);
    const getCoordChainId = vi
      .spyOn(coord, 'getChainId')
      .mockResolvedValue(pooledTestnetDeployment.coordinator.chainId);
    const readCoordContract = vi
      .spyOn(coord, 'readContract')
      .mockImplementation(async ({ functionName }) => {
        if (functionName === 'deploymentId')
          return pooledTestnetDeployment.deploymentId;
        if (functionName === 'registers')
          return pooledTestnetDeployment.pool.shareRegister;
        if (functionName === '_SERVICE_PROVIDER')
          return pooledTestnetDeployment.coordinator.system;
        throw new Error(`Unexpected coordinator call: ${String(functionName)}`);
      });

    await requireRegistry(pooledTestnetDeployment);
    await requireRegistry(pooledTestnetDeployment);
    expect(getCoordChainId).toHaveBeenCalledTimes(1);
    expect(readCoordContract).toHaveBeenCalledTimes(3);

    await requireRegistry(pooledTestnetDeployment, true);
    expect(getCoordChainId).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(300_000);
    await requireRegistry(pooledTestnetDeployment);
    expect(getCoordChainId).toHaveBeenCalledTimes(3);

    const route = pooledTestnetDeployment.routes[0]!;
    const routeRpc = client(route.chainId);
    const getRouteChainId = vi
      .spyOn(routeRpc, 'getChainId')
      .mockResolvedValue(route.chainId);
    const readRouteContract = vi
      .spyOn(routeRpc, 'readContract')
      .mockImplementation(async ({ functionName }) => {
        if (functionName === 'deploymentId')
          return pooledTestnetDeployment.deploymentId;
        if (functionName === 'token') return route.token;
        if (functionName === 'coordinator')
          return pooledTestnetDeployment.coordinator.address;
        if (functionName === '_SERVICE_PROVIDER') return route.callbackProxy;
        if (functionName === 'poolVault') return route.poolVault;
        if (functionName === 'poolId')
          return pooledTestnetDeployment.pool.poolId;
        if (functionName === 'router') return route.router;
        throw new Error(`Unexpected route call: ${String(functionName)}`);
      });

    await requireRoute(pooledTestnetDeployment, route.chainId);
    await requireRoute(pooledTestnetDeployment, route.chainId);
    expect(getRouteChainId).toHaveBeenCalledTimes(1);
    expect(readRouteContract).toHaveBeenCalledTimes(8);

    await requireRoute(pooledTestnetDeployment, route.chainId, true);
    expect(getRouteChainId).toHaveBeenCalledTimes(2);
  });
});
