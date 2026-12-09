import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
} from 'viem';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledAbis,
  pooledTestnetDeployment,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import {
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { runSetup, serviceLink } from './agent-client.js';
import { agentPreferenceMessage } from './agent-preferences.js';
import {
  checkedDeployment,
  checkAgentTransaction,
  signStep,
} from './agent-wallet.js';
import { setupQuoteId } from './agent-checkout.js';
import type { AgentPlan } from './agent-actions.js';

const address = (value: number) =>
  ('0x' + value.toString(16).padStart(40, '0')) as Address;
const routes = [
  {
    chainId: 31337,
    token: address(2),
    poolVault: address(3),
    router: address(4),
  },
  {
    chainId: 31338,
    token: address(5),
    poolVault: address(6),
    router: address(7),
  },
];
const deployment = {
  deploymentId: zeroHash,
  release: 'local-v02-001',
  protocolVersion: '0.2',
  operator: address(8),
  coordinator: {
    chainId: 31339,
    address: address(10),
    mandates: address(11),
    system: address(12),
    startBlock: '0',
  },
  pool: { poolId: zeroHash, shareRegister: address(13) },
  merchants: [],
  providers: [],
  correctiveParticipant: { participantId: zeroHash, owner: address(9) },
  routes: routes.map((route) => ({
    ...route,
    decimals: 6,
    startBlock: '0',
    callbackProxy: address(14),
    correctiveVault: address(15),
    merchantVaults: [],
  })),
} satisfies PooledDeployment;
const terms = {
  floor: '0',
  trigger: '10000',
  lot: '10000',
  maximumFee: '100',
  validityHours: 24,
};
const owner = address(1);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
test('wallet refuses an oversized allowance, a redirected allowance, and an unrequested deposit', async () => {
  const request = {
    ...terms,
    owner,
    deposit: { chainId: 31338, amount: '1000', minimumShares: '900' },
  };
  const data = (spender: Address, amount: bigint) =>
    encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [spender, amount],
    });
  const approved = {
    kind: 'transaction',
    step: 'approve',
    value: '0',
    chainId: 31338,
    to: address(5),
    data: data(address(6), 1000n),
  } as const;
  await checkAgentTransaction(deployment, request, approved, 0n, 0n, {});
  for (const altered of [data(address(1), 1000n), data(address(6), 1001n)]) {
    await expect(
      checkAgentTransaction(
        deployment,
        request,
        { ...approved, data: altered },
        0n,
        0n,
        {},
      ),
    ).rejects.toThrow('outside authorized');
  }
  await expect(
    checkAgentTransaction(
      deployment,
      { ...terms, owner },
      approved,
      0n,
      0n,
      {},
    ),
  ).rejects.toThrow('Deposit outside');
});
test('discovery cannot relabel a public chain as local or redirect local signers from the Internet', () => {
  expect(() =>
    checkedDeployment(
      {
        ...deployment,
        routes: deployment.routes.map((r, i) => ({
          ...r,
          chainId: i ? 1301 : 84532,
        })),
      },
      'http://localhost/agent',
    ),
  ).toThrow('manifest');
  expect(() =>
    checkedDeployment(deployment, 'https://foreign.example/agent'),
  ).toThrow('loopback');
  expect(
    checkedDeployment(
      pooledTestnetDeployment,
      'https://tidepool.example/api/v02/agent',
    ).release,
  ).toBe('pooled-testnet-003');
  expect(() =>
    checkedDeployment(
      {
        ...pooledTestnetDeployment,
        routes: pooledTestnetDeployment.routes.map((r, i) =>
          i === 1 ? { ...r, router: address(99) } : r,
        ),
      },
      'https://tidepool.example/api/v02/agent',
    ),
  ).toThrow('Unrecognized public signing targets');
});
test('service discovery rejects foreign origins before making authenticated requests', () => {
  expect(
    serviceLink('https://test.example/api/v02/agent', './agent/deployment'),
  ).toBe('https://test.example/api/v02/agent/deployment');
  expect(() =>
    serviceLink(
      'https://test.example/api/v02/agent',
      'https://other.example/key',
    ),
  ).toThrow('same-origin');
});
function makeSetupFetch(
  fee: {
    scheme: 'exact';
    network: `eip155:${number}`;
    asset: Address;
    payTo: Address;
    amount: string;
    maxTimeoutSeconds: number;
    extra: { name: string; version: string; endpointId: string };
  },
  quote: ReturnType<typeof setupQuoteId> extends string
    ? Record<string, unknown>
    : never,
  plan: AgentPlan,
  onCheckout?: (header: string, body: RequestInit['body']) => Response | void,
) {
  return (path: string, init: RequestInit): Response | undefined => {
    if (path === '/agent')
      return Response.json({
        deployment: './agent/deployment',
        preview: './treasury-setups/preview',
        checkout: './treasury-setups',
        fee: { ...fee, chainId: 31337 },
      });
    if (path === '/agent/deployment') return Response.json(deployment);
    if (path === '/treasury-setups/preview')
      return Response.json({ quote, plan });
    if (path === '/treasury-setups') {
      const header = new Headers(init.headers).get('payment-signature');
      if (!header)
        return new Response(null, {
          status: 402,
          headers: {
            'payment-required': encodePaymentRequiredHeader({
              x402Version: 2,
              accepts: [fee],
              resource: {
                url: 'http://127.0.0.1/treasury-setups',
                description: 'setup',
                mimeType: 'application/json',
              },
            }),
          },
        });
      const custom = onCheckout?.(header, init.body);
      if (custom) return custom;
      return Response.json(
        { jobId: quote.id, accessToken: 'test' },
        {
          headers: {
            'payment-response': encodePaymentResponseHeader({
              success: true,
              transaction: zeroHash,
              network: fee.network,
            }),
          },
        },
      );
    }
    return undefined;
  };
}

test('lost checkout response resumes the identical signed purchase across client runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'treasury-client-'));
  try {
    const key = generatePrivateKey();
    const wallet = privateKeyToAccount(key);
    const request = { ...terms, owner: wallet.address };
    const expiry = Math.floor(Date.now() / 1000) + 86400;
    const chains = [31337, 31338, 31339].map((chainId) => ({
      chainId,
      steps: [],
      nativeBalanceWei: '10',
      estimatedExecutionFeeWei: chainId === 31337 ? '8' : '0',
      setupFeeAtomic: chainId === 31337 ? '10000' : '0',
      lpPrincipalAtomic: '0',
      belowEstimatedGas: false,
    }));
    const plan = {
      deploymentId: zeroHash,
      merchantId: zeroHash,
      request,
      sourceChainId: 31337,
      destinationChainId: 31338,
      expectedRevision: '0',
      sourceVault: null,
      policyRevision: null,
      preferencesPublished: false,
      depositId: null,
      receipts: {},
      previewBlocks: {},
      expiresAt: String(expiry),
      funding: { chains, basis: 'test' },
    } satisfies AgentPlan;
    const sweepStatus = {
      setup: 'configured',
      sweep: { sourceDebit: zeroHash },
      liquidity: null,
    };
    const fee = {
      scheme: 'exact',
      network: 'eip155:31337',
      asset: address(2),
      payTo: address(9),
      amount: '10000',
      maxTimeoutSeconds: 300,
      extra: { name: 'USDC', version: '2', endpointId: 'treasury-setup' },
    } as const;
    const core = {
      salt: zeroHash,
      deploymentId: zeroHash,
      request,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      fee,
    };
    const quote = { ...core, id: setupQuoteId(core, plan) };
    const entry = 'http://127.0.0.1/agent';
    vi.stubEnv('AGENT_ENTRY_URL', entry);
    vi.stubEnv('AGENT_PRIVATE_KEY', key);
    vi.stubEnv('AGENT_REQUEST_JSON', JSON.stringify(terms));
    vi.stubEnv('AGENT_GAS_LIMITS_JSON', '{}');
    vi.stubEnv('AGENT_JOURNAL', join(dir, 'run.sqlite'));
    const purchases: string[] = [];
    const baseFetch = makeSetupFetch(fee, quote, plan, (header, body) => {
      purchases.push(header + body);
      if (purchases.length === 1) throw Error('lost response');
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const handled = baseFetch(path, init);
      if (handled) return handled;
      if (
        path === '/treasury-setups/' + quote.id &&
        new Headers(init.headers).get('authorization') === 'Bearer test'
      )
        return Response.json({
          plan,
          status: sweepStatus,
          action: { kind: 'complete' },
        });
      throw Error('Unexpected request');
    });
    await expect(runSetup()).rejects.toThrow(
      'Gas budget below estimated execution fee on chain 31337',
    );
    expect(purchases).toHaveLength(0);
    vi.stubEnv('AGENT_GAS_LIMITS_JSON', '{"31337":"8"}');
    await expect(runSetup()).rejects.toThrow('lost response');
    const retryTime = (core.expiresAt + 1) * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(retryTime);
    const completed = await runSetup();
    expect(completed.jobId).toBe(quote.id);
    expect(completed.status).toEqual(sweepStatus);
    expect(purchases).toHaveLength(2);
    expect(purchases[0]).toBe(purchases[1]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('runSetup verifies, signs, and submits preferences and endpoint steps and rejects tampered endpoint requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'treasury-client-endpoint-'));
  try {
    const key = generatePrivateKey();
    const wallet = privateKeyToAccount(key);
    const request = { ...terms, owner: wallet.address };
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + 86400;
    const { merchantId } = derivedPooledMerchant(
      deployment.deploymentId,
      wallet.address,
    );
    const vault = address(31);
    const chains = [31337, 31338, 31339].map((chainId) => ({
      chainId,
      steps: [],
      nativeBalanceWei: '100',
      estimatedExecutionFeeWei: '0',
      setupFeeAtomic: chainId === 31337 ? '10000' : '0',
      lpPrincipalAtomic: '0',
      belowEstimatedGas: false,
    }));
    const plan = {
      deploymentId: deployment.deploymentId,
      merchantId,
      request,
      sourceChainId: 31337,
      destinationChainId: 31338,
      expectedRevision: '0',
      sourceVault: vault,
      policyRevision: '1',
      preferencesPublished: false,
      endpointPublished: false,
      endpointRevision: '1',
      endpointIssuedAt: String(now),
      endpointAcceptedChainIds: [31337],
      depositId: null,
      receipts: {},
      previewBlocks: {},
      expiresAt: String(expiry),
      funding: { chains, basis: 'test' },
    } satisfies AgentPlan;
    const fee = {
      scheme: 'exact',
      network: 'eip155:31337',
      asset: address(2),
      payTo: address(9),
      amount: '10000',
      maxTimeoutSeconds: 300,
      extra: { name: 'USDC', version: '2', endpointId: 'treasury-setup' },
    } as const;
    const core = {
      salt: zeroHash,
      deploymentId: deployment.deploymentId,
      request,
      expiresAt: now + 60,
      fee,
    };
    const quote = { ...core, id: setupQuoteId(core, plan) };
    const prefMsg = agentPreferenceMessage({
      deploymentId: deployment.deploymentId,
      merchantId,
      owner: wallet.address,
      policyRevision: '1',
      destinationChainId: 31338,
      expiresAt: String(expiry),
    });
    const endpointMsg = merchantEndpointMessage({
      deploymentId: deployment.deploymentId,
      merchantId,
      endpointId: 'report',
      owner: wallet.address,
      revision: '1',
      issuedAt: String(now),
      expiresAt: String(expiry),
      acceptedChainIds: [31337],
      treasury: {
        policyRevision: '1',
        destinationsInPreferenceOrder: [31338],
        allowRetainLocally: false,
      },
    });
    const expectedRule = {
      poolId: deployment.pool.poolId,
      sourceChainId: 31337n,
      sourceVault: vault,
      destinationChainId: 31338n,
      destinationRecipient: wallet.address,
      operatorRecipient: deployment.operator,
      operatingFloor: BigInt(terms.floor),
      accumulationThreshold: BigInt(terms.trigger),
      grossLot: BigInt(terms.lot),
      maximumFee: BigInt(terms.maximumFee),
      minimumNet: BigInt(terms.lot) - BigInt(terms.maximumFee),
      expiresAt: BigInt(expiry),
    };
    const zeroRule = {
      ...expectedRule,
      sourceChainId: 0n,
      sourceVault: zeroAddress,
      destinationChainId: 0n,
      destinationRecipient: zeroAddress,
      operatorRecipient: zeroAddress,
      poolId: zeroHash,
      operatingFloor: 0n,
      accumulationThreshold: 0n,
      grossLot: 0n,
      maximumFee: 0n,
      minimumNet: 0n,
      expiresAt: 0n,
    };

    let stage: 'preferences' | 'endpoint' | 'complete' = 'preferences';
    const submitted: Array<{ step: string; signature: string }> = [];
    let tamperEndpoint = false;
    const baseFetch = makeSetupFetch(fee, quote, plan);

    vi.stubEnv('AGENT_ENTRY_URL', 'http://127.0.0.1/agent');
    vi.stubEnv('AGENT_PRIVATE_KEY', key);
    vi.stubEnv('AGENT_REQUEST_JSON', JSON.stringify(terms));
    vi.stubEnv('AGENT_GAS_LIMITS_JSON', '{}');
    vi.stubEnv('AGENT_JOURNAL', join(dir, 'run.sqlite'));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.port === '9545' || parsed.port === '9547') {
        const rpcReq = JSON.parse(String(init.body)) as {
          id: number;
          method: string;
          params?: unknown[];
        };
        const chainId = parsed.port === '9545' ? 31337 : 31339;
        let result: unknown;
        if (rpcReq.method === 'eth_chainId') {
          result = toHex(chainId);
        } else if (rpcReq.method === 'eth_getBlockByNumber') {
          result = {
            number: '0xd',
            timestamp: toHex(now),
            hash: zeroHash,
            baseFeePerGas: '0x1',
          };
        } else if (rpcReq.method === 'eth_call') {
          const call = rpcReq.params![0] as { data: `0x${string}` };
          if (chainId === 31337) {
            result = encodeFunctionResult({
              abi: pooledAbis.PooledRouter,
              functionName: 'merchantVault',
              result: vault,
            });
          } else {
            const decoded = decodeFunctionData({
              abi: pooledAbis.TreasuryMandates,
              data: call.data,
            });
            if (decoded.functionName === 'revision') {
              result = encodeFunctionResult({
                abi: pooledAbis.TreasuryMandates,
                functionName: 'revision',
                result: 1n,
              });
            } else {
              const cid = decoded.args![1] as bigint;
              result = encodeFunctionResult({
                abi: pooledAbis.TreasuryMandates,
                functionName: 'sourceRule',
                result: cid === 31337n ? [1n, expectedRule] : [0n, zeroRule],
              });
            }
          }
        }
        return Response.json({ jsonrpc: '2.0', id: rpcReq.id, result });
      }
      const path = parsed.pathname;
      const handled = baseFetch(path, init);
      if (handled) return handled;
      if (path === '/treasury-setups/' + quote.id) {
        const currentPlan = {
          ...plan,
          preferencesPublished: stage !== 'preferences',
          endpointPublished: stage === 'complete',
        };
        const action =
          stage === 'preferences'
            ? { kind: 'signature', step: 'preferences', message: prefMsg }
            : stage === 'endpoint'
              ? {
                  kind: 'signature',
                  step: 'endpoint',
                  message: tamperEndpoint ? endpointMsg + '!' : endpointMsg,
                }
              : { kind: 'complete' };
        return Response.json({
          plan: currentPlan,
          status: { setup: stage === 'complete' ? 'configured' : 'pending' },
          action,
        });
      }
      if (path === '/treasury-setups/' + quote.id + '/steps/preferences') {
        const body = JSON.parse(String(init.body)) as { signature: string };
        submitted.push({ step: 'preferences', signature: body.signature });
        stage = 'endpoint';
        return Response.json({});
      }
      if (path === '/treasury-setups/' + quote.id + '/steps/endpoint') {
        const body = JSON.parse(String(init.body)) as { signature: string };
        submitted.push({ step: 'endpoint', signature: body.signature });
        stage = 'complete';
        return Response.json({});
      }
      throw Error('Unexpected request: ' + path);
    });

    tamperEndpoint = true;
    await expect(runSetup()).rejects.toThrow(
      'Unexpected endpoint signature request',
    );
    expect(submitted.map((s) => s.step)).toEqual(['preferences']);

    tamperEndpoint = false;
    const completed = await runSetup();
    expect(completed.jobId).toBe(quote.id);
    expect(submitted.map((s) => s.step)).toEqual(['preferences', 'endpoint']);

    // Verify signStep budget error includes chainId, cost, budget, gas, and maxFeePerGas.
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const rpcReq = JSON.parse(String(init.body)) as {
        id: number;
        method: string;
      };
      const map: Record<string, unknown> = {
        eth_chainId: toHex(5318007),
        eth_getTransactionCount: '0x0',
        eth_estimateGas: toHex(1_200_000),
        eth_maxPriorityFeePerGas: toHex(1_000_000_000),
        eth_getBlockByNumber: {
          number: '0x1',
          timestamp: toHex(now),
          hash: zeroHash,
          baseFeePerGas: toHex(50_000_000_000),
        },
      };
      return Response.json({
        jsonrpc: '2.0',
        id: rpcReq.id,
        result: map[rpcReq.method] ?? '0x0',
      });
    });
    await expect(
      signStep(
        wallet,
        {
          kind: 'transaction',
          step: 'policy',
          chainId: 5318007,
          to: address(11),
          data: '0x',
          value: '0',
        },
        1000n,
        { '5318007': 'http://127.0.0.1:9999' },
      ),
    ).rejects.toThrow(
      /Native gas budget exceeded on chain 5318007: cost \d+ wei > budget 1000 wei \(gas=1200000, maxFeePerGas=\d+\)/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('checkAgentTransaction supports reverse 31338 -> 31337 corridor and custom destinationRecipient', async () => {
  const contractRecipient = address(99);
  const reverseRequest = {
    ...terms,
    owner,
    sourceChainId: 31338,
    destinationChainId: 31337,
    destinationRecipient: contractRecipient,
  };
  await checkAgentTransaction(
    deployment,
    reverseRequest,
    {
      kind: 'transaction',
      step: 'vault',
      chainId: 31338,
      to: routes[1]!.router,
      data: encodeFunctionData({
        abi: pooledAbis.PooledRouter,
        functionName: 'createMerchantVault',
      }),
      value: '0',
    },
    0n,
    0n,
    {},
  );
});
