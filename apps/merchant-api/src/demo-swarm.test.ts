import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import {
  pooledTestnetDeployment,
  type PooledAcceptanceOption,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { zeroHash, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import {
  computeStaggerDelays,
  deriveSwarmBuyers,
  formatAtomicUsdc,
  formatSwarmLine,
  inspectChallenge,
  parseAtomicUsdc,
  parsePlan,
  parseSwarmArgs,
  runSwarm,
  type SwarmRunSummary,
} from './demo-swarm.js';

const TEST_MNEMONIC =
  'test test test test test test test test test test test junk';
const MERCHANT_ID = ('0x' + '11'.repeat(32)) as Hex;
const RESOURCE_URL = `http://127.0.0.1:3001/merchants/${MERCHANT_ID}/report`;

const address = (n: number) =>
  ('0x' + n.toString(16).padStart(40, '0')) as Address;

const localDeployment: PooledDeployment = {
  ...pooledTestnetDeployment,
  release: 'local-v02-001',
  coordinator: {
    ...pooledTestnetDeployment.coordinator,
    chainId: 31339,
  },
  routes: [
    {
      ...pooledTestnetDeployment.routes[0]!,
      chainId: 31337,
      token: address(101),
      merchantVaults: [{ merchantId: MERCHANT_ID, vault: address(201) }],
    },
    {
      ...pooledTestnetDeployment.routes[1]!,
      chainId: 31338,
      token: address(102),
      merchantVaults: [{ merchantId: MERCHANT_ID, vault: address(202) }],
    },
  ],
};

function makeChallengeResponse(
  amountByChain: Record<number, string>,
): Response {
  const payload: PaymentRequired = {
    x402Version: 2,
    resource: {
      url: RESOURCE_URL,
      description: 'Report',
      mimeType: 'application/json',
    },
    accepts: Object.entries(amountByChain).map(([chainId, amount]) => ({
      scheme: 'exact',
      network: `eip155:${chainId}` as `eip155:${number}`,
      amount,
      asset: Number(chainId) === 31337 ? address(101) : address(102),
      payTo: Number(chainId) === 31337 ? address(201) : address(202),
      maxTimeoutSeconds: 300,
      extra: {
        name: 'USD Coin',
        version: '2',
        revision: '1',
        deploymentId: zeroHash,
        merchantId: MERCHANT_ID,
        endpointId: 'report',
      },
    })),
  };
  return new Response('Payment Required', {
    status: 402,
    headers: {
      'payment-required': encodePaymentRequiredHeader(payload),
    },
  });
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

describe('demo-swarm plan and CLI parsing', () => {
  test('parses CLI flags including -- separator', () => {
    const parsed = parseSwarmArgs([
      '--',
      '--plan',
      'base:10,unichain:1',
      '--amount',
      '100000',
      '--fund',
      '--out',
      'out/run.json',
      '--seed',
      '77',
    ]);
    expect(parsed).toEqual({
      plan: 'base:10,unichain:1',
      amount: 100_000n,
      fund: true,
      out: 'out/run.json',
      seed: 77,
      help: false,
    });

    expect(
      parseSwarmArgs(['--plan', 'base:5', '--sequential', '--delay', '3000']),
    ).toMatchObject({
      plan: 'base:5',
      sequential: true,
      delayMs: 3000,
    });
    expect(() => parseSwarmArgs(['--delay', '-1'])).toThrow(/Invalid delay/);
    expect(() => parseSwarmArgs(['--delay', 'abc'])).toThrow(/Invalid delay/);
  });

  test('maps aliases to local and testnet deployment chain IDs', () => {
    expect(parsePlan('base:10,unichain:1', localDeployment)).toEqual([
      { key: 'base', label: 'Base', chainId: 31337, count: 10 },
      { key: 'unichain', label: 'Unichain', chainId: 31338, count: 1 },
    ]);
    expect(parsePlan('Base-Sepolia:2,1301:3', pooledTestnetDeployment)).toEqual(
      [
        { key: 'base', label: 'Base', chainId: 84532, count: 2 },
        { key: 'unichain', label: 'Unichain', chainId: 1301, count: 3 },
      ],
    );
  });

  test('rejects invalid, zero, unknown, and duplicate chains in --plan', () => {
    expect(() => parsePlan('', localDeployment)).toThrow();
    expect(() => parsePlan('base:0', localDeployment)).toThrow();
    expect(() => parsePlan('base:-1', localDeployment)).toThrow();
    expect(() => parsePlan('arbitrum:2', localDeployment)).toThrow();
    expect(() => parsePlan('base:2,31337:1', localDeployment)).toThrow();
  });
});

describe('demo-swarm HD derivation and atomic USDC math', () => {
  test('derives deterministic buyer addresses at HD indices 0..N-1', () => {
    const plan = parsePlan('base:10,unichain:1', localDeployment);
    const buyers = deriveSwarmBuyers(TEST_MNEMONIC, plan);
    expect(buyers).toHaveLength(11);
    expect(buyers[0]!.persona).toBe('research-bot-01');
    expect(buyers[2]!.persona).toBe('research-bot-03');
    expect(buyers[10]!.persona).toBe('research-bot-11');
    expect(buyers[10]!.chainKey).toBe('unichain');
    expect(buyers[10]!.chainId).toBe(31338);
    for (let i = 0; i < buyers.length; i++) {
      expect(buyers[i]!.hdIndex).toBe(i);
      expect(buyers[i]!.address).toBe(
        mnemonicToAccount(TEST_MNEMONIC, { addressIndex: i }).address,
      );
    }
  });

  test('parses and formats integer atomic USDC without floats', () => {
    expect(parseAtomicUsdc('100000')).toBe(100_000n);
    expect(parseAtomicUsdc('10000')).toBe(10_000n);
    expect(() => parseAtomicUsdc('0')).toThrow();
    expect(() => parseAtomicUsdc('0.10')).toThrow();
    expect(() => parseAtomicUsdc('-10000')).toThrow();
    expect(() => parseAtomicUsdc('abc')).toThrow();

    expect(formatAtomicUsdc(0n)).toBe('0.00');
    expect(formatAtomicUsdc(10_000n)).toBe('0.01');
    expect(formatAtomicUsdc(100_000n)).toBe('0.10');
    expect(formatAtomicUsdc(1_000_000n)).toBe('1.00');
    expect(formatAtomicUsdc(10_001n)).toBe('0.010001');
  });

  test('computes deterministic seeded stagger intervals in [300, 800] ms', () => {
    const a = computeStaggerDelays(11, 402);
    const b = computeStaggerDelays(11, 402);
    const c = computeStaggerDelays(11, 999);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a[0]).toBe(0);
    for (let i = 1; i < a.length; i++) {
      const gap = a[i]! - a[i - 1]!;
      expect(gap).toBeGreaterThanOrEqual(300);
      expect(gap).toBeLessThanOrEqual(800);
    }
  });

  test('formats coloured lines for Base, Unichain, aqua success, and red errors', () => {
    const txHash = ('0x' + '12ab'.repeat(16)) as Hex;
    const paidPlain = formatSwarmLine(
      {
        kind: 'paid',
        persona: 'research-bot-03',
        chainKey: 'base',
        chainLabel: 'Base',
        amount: 100_000n,
        txHash,
      },
      false,
    );
    expect(paidPlain).toBe(
      'research-bot-03 · Base · paid 0.10 USDC · 0x12ab…12ab',
    );

    const paidAnsi = formatSwarmLine(
      {
        kind: 'paid',
        persona: 'research-bot-03',
        chainKey: 'base',
        chainLabel: 'Base',
        amount: 100_000n,
        txHash,
      },
      true,
    );
    expect(paidAnsi).toContain('\x1b[38;2;56;142;255mBase\x1b[0m');
    expect(paidAnsi).toContain('\x1b[38;2;45;212;191mpaid 0.10 USDC\x1b[0m');

    const failAnsi = formatSwarmLine(
      {
        kind: 'failed',
        persona: 'research-bot-11',
        chainKey: 'unichain',
        chainLabel: 'Unichain',
        reason: 'HTTP 402',
      },
      true,
    );
    expect(failAnsi).toContain('\x1b[38;2;252;114;255mUnichain\x1b[0m');
    expect(failAnsi).toContain(
      '\x1b[38;2;248;113;113mfailed (HTTP 402)\x1b[0m',
    );
  });
});

describe('demo-swarm challenge validation and execution', () => {
  test('fails on price mismatch and includes body text on non-402 challenge errors', async () => {
    const plan = parsePlan('base:10,unichain:1', localDeployment);
    await expect(
      inspectChallenge(
        RESOURCE_URL,
        plan,
        100_000n,
        async () => new Response('service unavailable', { status: 503 }),
      ),
    ).rejects.toThrow(/got HTTP 503: service unavailable/);
    await expect(
      inspectChallenge(RESOURCE_URL, plan, 100_000n, async () =>
        makeChallengeResponse({ 31337: '10000', 31338: '10000' }),
      ),
    ).rejects.toThrow(
      /Price mismatch on Base.*expected 100000.*requires 10000/,
    );
  });

  test('runs swarm sequentially in buyer order with no concurrent overlap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reactive402-swarm-seq-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const outPath = join(dir, 'swarm-seq.json');

    const accepts: PooledAcceptanceOption[] = [31337].map((chainId) => ({
      scheme: 'exact',
      network: `eip155:${chainId}`,
      amount: '10000',
      asset: address(101),
      payTo: address(201),
      maxTimeoutSeconds: 300,
      extra: {
        name: 'USD Coin',
        version: '2',
        revision: '1',
        deploymentId: zeroHash,
        merchantId: MERCHANT_ID,
        endpointId: 'report',
      },
    }));

    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const summary = await runSwarm(
      {
        plan: 'base:3',
        amount: 10_000n,
        fund: false,
        sequential: true,
        delayMs: 5,
        out: outPath,
        seed: 7,
        url: RESOURCE_URL,
        help: false,
      },
      {
        env: { SWARM_MNEMONIC: TEST_MNEMONIC },
        useColor: false,
        log: () => {},
        fetchImpl: async () => makeChallengeResponse({ 31337: '10000' }),
        loadContext: async () => ({
          deployment: localDeployment,
          clients: new Map(),
          chains: new Map(),
          accepts,
        }),
        executePurchase: async ({ buyer }) => {
          active++;
          maxActive = Math.max(maxActive, active);
          order.push(buyer.persona);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active--;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              'payment-response': encodePaymentResponseHeader({
                success: true,
                transaction: ('0x' +
                  String(buyer.hdIndex + 1).padStart(64, 'b')) as Hex,
                network: `eip155:${buyer.chainId}`,
              }),
            },
          });
        },
      },
    );

    expect(maxActive).toBe(1);
    expect(order).toEqual([
      'research-bot-01',
      'research-bot-02',
      'research-bot-03',
    ]);
    expect(summary.succeeded).toBe(3);
    expect(summary.failed).toBe(0);
  });

  test('runs swarm once per buyer with no retries and writes JSON summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reactive402-swarm-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const outPath = join(dir, 'swarm-run.json');

    const accepts: PooledAcceptanceOption[] = [31337, 31338].map((chainId) => ({
      scheme: 'exact',
      network: `eip155:${chainId}`,
      amount: '10000',
      asset: chainId === 31337 ? address(101) : address(102),
      payTo: chainId === 31337 ? address(201) : address(202),
      maxTimeoutSeconds: 300,
      extra: {
        name: 'USD Coin',
        version: '2',
        revision: '1',
        deploymentId: zeroHash,
        merchantId: MERCHANT_ID,
        endpointId: 'report',
      },
    }));

    const calls = new Map<string, number>();
    const lines: string[] = [];
    const summary = await runSwarm(
      {
        plan: 'base:2,unichain:1',
        amount: 100_000n,
        fund: false,
        out: outPath,
        seed: 7,
        url: RESOURCE_URL,
        help: false,
      },
      {
        env: { SWARM_MNEMONIC: TEST_MNEMONIC },
        minStaggerMs: 0,
        maxStaggerMs: 0,
        useColor: false,
        log: (line) => lines.push(line),
        fetchImpl: async () =>
          makeChallengeResponse({ 31337: '100000', 31338: '100000' }),
        loadContext: async () => ({
          deployment: localDeployment,
          clients: new Map(),
          chains: new Map(),
          accepts,
        }),
        executePurchase: async ({ buyer }) => {
          calls.set(buyer.persona, (calls.get(buyer.persona) ?? 0) + 1);
          if (buyer.persona === 'research-bot-02') {
            return new Response('pending', { status: 409 });
          }
          const tx = ('0x' +
            String(buyer.hdIndex + 1).padStart(64, 'a')) as Hex;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              'payment-response': encodePaymentResponseHeader({
                success: true,
                transaction: tx,
                network: `eip155:${buyer.chainId}`,
              }),
            },
          });
        },
      },
    );

    expect(summary.total).toBe(3);
    expect(summary.succeeded).toBe(2);
    expect(summary.failed).toBe(1);
    expect([...calls.values()]).toEqual([1, 1, 1]);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(
      'research-bot-02 · Base · failed (HTTP 409: pending)',
    );

    const disk = JSON.parse(readFileSync(outPath, 'utf8')) as SwarmRunSummary;
    expect(disk.expectedAmount).toBe('100000');
    expect(disk.results).toHaveLength(3);
    expect(disk.results[0]).toMatchObject({
      address: mnemonicToAccount(TEST_MNEMONIC, { addressIndex: 0 }).address,
      chain: 'base',
      amount: '100000',
      status: 200,
      ok: true,
    });
    expect(disk.results[2]!.chain).toBe('unichain');
    expect(readFileSync(outPath, 'utf8')).not.toContain(TEST_MNEMONIC);
  });
});
