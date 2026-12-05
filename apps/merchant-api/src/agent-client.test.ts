import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, erc20Abi, zeroHash, type Address } from 'viem';
import {
  pooledTestnetDeployment,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import {
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { runSetup, serviceLink } from './agent-client.js';
import { checkedDeployment, checkAgentTransaction } from './agent-wallet.js';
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
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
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
        purchases.push(header + init.body);
        if (purchases.length === 1) throw Error('lost response');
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
