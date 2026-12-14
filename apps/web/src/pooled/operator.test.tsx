// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isAddressEqual,
  parseEther,
  type Address,
  type Hash,
  type Hex,
} from 'viem';
import {
  pooledTestnetDeployment,
  type PooledDeployment,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mockCoordClient = {
  getChainId: vi.fn(),
  readContract: vi.fn(),
  simulateContract: vi.fn(),
  estimateGas: vi.fn(),
  getTransactionReceipt: vi.fn(),
};

const mockRouteClients = new Map<number, Record<string, unknown>>();

vi.mock('./local.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./local.js')>();
  return {
    ...actual,
    client: vi.fn((id: number) => {
      if (id === pooledTestnetDeployment.coordinator.chainId) {
        return mockCoordClient;
      }
      const routeClient = mockRouteClients.get(id);
      if (routeClient) return routeClient;
      return actual.client(id);
    }),
    requireRegistry: vi.fn(async (d: PooledDeployment) => ({
      coord: mockCoordClient,
      registry: {
        abi: actual.V,
        address: d.coordinator.address,
      },
    })),
    requireRoute: vi.fn(async (d: PooledDeployment, id: number) => {
      const route = d.routes.find((r) => r.chainId === id)!;
      return {
        rpc: mockRouteClients.get(id),
        route,
        router: { address: route.router },
      };
    }),
  };
});

vi.mock('./intent-data.js', () => ({
  coordinatorOperator: vi.fn(async (d: PooledDeployment) => ({
    coord: mockCoordClient,
    registry: {
      abi: [],
      address: d.coordinator.address,
    },
  })),
  readPause: vi.fn(async (d: PooledDeployment) => ({
    pool: false,
    routes: d.routes.map((r) => ({ chainId: r.chainId, paused: false })),
    operator: d.operator,
  })),
}));

vi.mock('./pool-data.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pool-data.js')>();
  return {
    ...actual,
    poolTerms: vi.fn(async () => ({
      supply: 0n,
      phase: 0,
      impaired: false,
      cap: 1_000_000_000n,
      sides: [],
      nav: 0n,
    })),
  };
});

import { Operator } from './Operator.js';
import { Pools } from './PoolPages.js';
import { readPoolInventory } from './pool-data.js';
import type { LocalWallet } from './local.js';

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function flushRpcBatch() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await flushMicrotasks();
}

function makeDeployment(
  release: PooledDeployment['release'] = 'pooled-testnet-004',
): PooledDeployment {
  return {
    ...pooledTestnetDeployment,
    release,
  };
}

function makeView(d: PooledDeployment): PooledTreasuryView {
  const nowSec = String(Math.floor(Date.now() / 1000));
  const obs = {
    chainId: d.coordinator.chainId,
    blockNumber: '100',
    blockHash: ('0x' + '11'.repeat(32)) as Hash,
    txHash: null,
    logIndex: null,
    timestamp: nowSec,
  };
  return {
    deploymentId: d.deploymentId,
    poolId: d.pool.poolId,
    unit: 'usdcAtomic',
    timestamp: nowSec,
    inventory: [],
    merchantBalances: [],
    costs: [],
    sponsorship: [],
    sponsorFunding: [],
    signals: [],
    policies: [],
    intents: [],
    positions: [],
    fees: [],
    availability: null,
    quoteInputs: {
      revision: '1',
      band: {
        entryLow: '75000000',
        exitLow: '90000000',
        target: '100000000',
        exitHigh: '110000000',
        entryHigh: '125000000',
      },
      minimumTotalBps: '12',
      maximumTotalBps: '65',
      automationBps: '10',
      basePoolBps: '20',
      scarcityBps: '15',
      freshnessSeconds: '120',
      quoteSeconds: '45',
      prepareSeconds: '60',
      minimumNativeReserve: '100000000000000000',
    },
    feeReserves: [
      {
        chainId: d.coordinator.chainId,
        provider: d.coordinator.system,
        target: d.coordinator.address,
        nativeBalance: parseEther('0.5').toString(),
        reserve: parseEther('0.5').toString(),
        debt: '0',
        unit: 'wei',
        observation: obs,
      },
      {
        chainId: d.coordinator.chainId,
        provider: d.coordinator.system,
        target: d.coordinator.automator!,
        nativeBalance: parseEther('0.2').toString(),
        reserve: parseEther('0.2').toString(),
        debt: parseEther('0.05').toString(),
        unit: 'wei',
        observation: obs,
      },
    ],
  };
}

describe('Operator automator reserve actions & testnet generalizations', () => {
  beforeEach(() => {
    localStorage.clear();
    mockRouteClients.clear();
    vi.clearAllMocks();
    const rpcReply = (item: { id?: number; method?: string }) => ({
      jsonrpc: '2.0',
      id: item.id ?? 1,
      result:
        item.method === 'eth_estimateGas'
          ? '0x5208'
          : item.method === 'eth_getTransactionReceipt'
            ? {
                status: '0x1',
                transactionHash: '0x' + 'aa'.repeat(32),
                blockNumber: '0x64',
                blockHash: '0x' + '11'.repeat(32),
                from: pooledTestnetDeployment.operator,
                to: pooledTestnetDeployment.coordinator.automator,
                cumulativeGasUsed: '0x5208',
                gasUsed: '0x5208',
                logs: [],
                logsBloom: '0x' + '00'.repeat(256),
                transactionIndex: '0x0',
                type: '0x2',
              }
            : null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as
          { id?: number; method?: string } | { id?: number; method?: string }[];
        const payload = Array.isArray(parsed)
          ? parsed.map(rpcReply)
          : rpcReply(parsed);
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    if (typeof HTMLDialogElement !== 'undefined') {
      HTMLDialogElement.prototype.showModal = vi.fn();
      HTMLDialogElement.prototype.close = vi.fn();
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('displays lREACT on Lasna for pooled-testnet-004 and executes fundReserve & coverDebt against automator', async () => {
    const d = makeDeployment('pooled-testnet-004');
    const automatorAddr = d.coordinator.automator!;
    const txHash = ('0x' + 'aa'.repeat(32)) as Hash;
    const sendTransaction = vi.fn(async () => txHash);
    const wallet: LocalWallet = {
      account: d.operator,
      chainId: d.coordinator.chainId,
      error: '',
      connect: vi.fn(async () => {}),
      switchTo: vi.fn(async () => {}),
      signer: vi.fn(async () => ({ sendTransaction }) as never),
    } as unknown as LocalWallet;

    mockCoordClient.readContract.mockImplementation(
      async ({
        address,
        functionName,
      }: {
        address: Address;
        functionName: string;
      }) => {
        if (
          isAddressEqual(address, d.coordinator.address) &&
          functionName === 'automator'
        )
          return automatorAddr;
        if (isAddressEqual(address, automatorAddr)) {
          if (functionName === 'coordinator') return d.coordinator.address;
          if (functionName === 'operator') return d.operator;
          if (functionName === '_SERVICE_PROVIDER') return d.coordinator.system;
        }
        throw new Error(`Unexpected readContract ${address}.${functionName}`);
      },
    );
    mockCoordClient.simulateContract.mockImplementation(
      async (req: {
        address: Address;
        abi: unknown;
        functionName: string;
        value?: bigint;
      }) => ({
        request: req,
      }),
    );
    mockCoordClient.estimateGas.mockResolvedValue(21_000n);
    mockCoordClient.getTransactionReceipt.mockResolvedValue({
      status: 'success',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Operator
          deployment={d}
          view={makeView(d)}
          viewError={undefined}
          refresh={vi.fn()}
          wallet={wallet}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const automatorCard = container.querySelector('#funding-automator');
    expect(automatorCard).not.toBeNull();
    expect(automatorCard!.textContent).toContain('lREACT');

    // 1. Top up reserve on SweepAutomator
    const topUpBtn = Array.from(automatorCard!.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Top up reserve'),
    );
    expect(topUpBtn).toBeDefined();
    await act(async () => {
      topUpBtn!.click();
    });

    const input = container.querySelector('input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, '0.1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Confirm reserve top-up'),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await flushRpcBatch();
    });

    const continueBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Continue to wallet'),
    );
    expect(continueBtn).toBeDefined();
    await act(async () => {
      continueBtn!.click();
      await flushMicrotasks();
    });
    await act(async () => {
      await flushRpcBatch();
    });

    expect(mockCoordClient.simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: automatorAddr,
        functionName: 'fundReserve',
        value: parseEther('0.1'),
        account: d.operator,
      }),
    );
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        to: automatorAddr,
        value: parseEther('0.1'),
      }),
    );

    // 2. Cover provider debt on SweepAutomator
    vi.clearAllMocks();
    mockCoordClient.estimateGas.mockResolvedValue(21_000n);
    mockCoordClient.getTransactionReceipt.mockResolvedValue({
      status: 'success',
    });
    const coverBtn = Array.from(automatorCard!.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Cover provider debt'),
    );
    expect(coverBtn).toBeDefined();
    await act(async () => {
      coverBtn!.click();
      await flushRpcBatch();
    });

    const continueCoverBtn = Array.from(
      container.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Continue to wallet'));
    expect(continueCoverBtn).toBeDefined();
    await act(async () => {
      continueCoverBtn!.click();
      await flushMicrotasks();
    });
    await act(async () => {
      await flushRpcBatch();
    });

    expect(mockCoordClient.simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: automatorAddr,
        functionName: 'coverDebt',
        account: d.operator,
      }),
    );
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        to: automatorAddr,
      }),
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('uses 30s poll interval on pooled-testnet-004 and enforces testnet freshness in readPoolInventory', async () => {
    vi.useFakeTimers();
    const d = makeDeployment('pooled-testnet-004');
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const freshHash = ('0x' + '22'.repeat(32)) as Hex;

    for (const route of d.routes) {
      mockRouteClients.set(route.chainId, {
        getBlock: vi.fn(async () => ({
          number: 50n,
          hash: freshHash,
          timestamp: nowSec,
        })),
        readContract: vi.fn(async () => 1_000_000n),
      });
    }

    const wallet = {
      account: undefined,
      chainId: undefined,
      error: '',
      connect: vi.fn(async () => {}),
      switchTo: vi.fn(async () => {}),
      signer: vi.fn(),
    } as unknown as LocalWallet;

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Pools
          deployment={d}
          view={undefined}
          viewError={undefined}
          refresh={vi.fn()}
          wallet={wallet}
        />,
      );
      await Promise.resolve();
    });

    const baseClient = mockRouteClients.get(d.routes[0]!.chainId)! as {
      getBlock: ReturnType<typeof vi.fn>;
    };
    expect(baseClient.getBlock).toHaveBeenCalledTimes(2); // initial read + canonical check

    // At 3s (local interval), should NOT have polled again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(baseClient.getBlock).toHaveBeenCalledTimes(2);

    // At 12s, should still NOT have polled again on testnet (30s interval).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(baseClient.getBlock).toHaveBeenCalledTimes(2);

    // At 30s (testnet interval), SHOULD poll again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(18_000);
    });
    expect(baseClient.getBlock).toHaveBeenCalledTimes(4);

    await act(async () => {
      root.unmount();
    });

    // readPoolInventory rejects stale timestamp on pooled-testnet-004
    baseClient.getBlock.mockResolvedValue({
      number: 51n,
      hash: freshHash,
      timestamp: nowSec - 300n,
    });
    await expect(readPoolInventory(d, d.routes[0]!.chainId)).rejects.toThrow(
      'RPC head timestamp is out of date',
    );
  });
});
