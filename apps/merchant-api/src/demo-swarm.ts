import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  PooledAcceptance,
  pooledServiceEnvironment,
  type PooledAcceptanceOption,
  type PooledDeployment,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import {
  createWalletClient,
  erc20Abi,
  http,
  isHash,
  toHex,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { buyReport, type ExpectedPayment } from './buyer.js';

export type ChainKey = 'base' | 'unichain';

export interface SwarmCliOptions {
  plan: string;
  amount?: bigint;
  fund: boolean;
  sequential?: boolean;
  delayMs?: number;
  out: string;
  seed: number;
  url?: string;
  help: boolean;
}

export interface SwarmPlanEntry {
  key: ChainKey;
  label: 'Base' | 'Unichain';
  chainId: number;
  count: number;
}

export interface SwarmBuyer {
  persona: string;
  hdIndex: number;
  address: Address;
  privateKey: Hex;
  chainKey: ChainKey;
  chainLabel: 'Base' | 'Unichain';
  chainId: number;
}

export interface SwarmPaymentRecord {
  persona: string;
  hdIndex: number;
  address: Address;
  chain: ChainKey;
  chainId: number;
  amount: string;
  status: number | null;
  txHash: Hex | null;
  ok: boolean;
  error?: string;
}

export interface SwarmRunSummary {
  resourceUrl: string;
  expectedAmount: string;
  seed: number;
  startedAt: string;
  finishedAt: string;
  total: number;
  succeeded: number;
  failed: number;
  results: SwarmPaymentRecord[];
}

export type SwarmLogEvent =
  | {
      kind: 'paid';
      persona: string;
      chainKey: ChainKey;
      chainLabel: 'Base' | 'Unichain';
      amount: bigint;
      txHash: Hex;
    }
  | {
      kind: 'failed';
      persona: string;
      chainKey: ChainKey;
      chainLabel: 'Base' | 'Unichain';
      reason: string;
    }
  | {
      kind: 'funder';
      chainKey: ChainKey;
      chainLabel: 'Base' | 'Unichain';
      balance: bigint;
      needed: bigint;
    }
  | {
      kind: 'funded';
      persona: string;
      chainKey: ChainKey;
      chainLabel: 'Base' | 'Unichain';
      amount: bigint;
      txHash: Hex;
    }
  | {
      kind: 'funding-skipped';
      persona: string;
      chainKey: ChainKey;
      chainLabel: 'Base' | 'Unichain';
      balance: bigint;
    };

const ANSI = {
  reset: '\x1b[0m',
  baseBlue: '\x1b[38;2;56;142;255m',
  unichainPink: '\x1b[38;2;252;114;255m',
  aqua: '\x1b[38;2;45;212;191m',
  red: '\x1b[38;2;248;113;113m',
} as const;

export function parseAtomicUsdc(raw: string): bigint {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed))
    throw new Error(
      `Expected positive integer atomic USDC amount, got "${raw}"`,
    );
  const value = BigInt(trimmed);
  if (value >= 2n ** 256n) throw new Error('Atomic USDC amount overflow');
  return value;
}

export function formatAtomicUsdc(amount: bigint): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / 1_000_000n;
  const fraction = (abs % 1_000_000n)
    .toString()
    .padStart(6, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

export function shortHash(hash: Hex): string {
  return `${hash.slice(0, 6)}…${hash.slice(-4)}`;
}

export function formatSwarmLine(
  event: SwarmLogEvent,
  useColor = !process.env.NO_COLOR,
): string {
  const paint = (code: string, text: string) =>
    useColor ? `${code}${text}${ANSI.reset}` : text;
  const chainColor =
    event.chainKey === 'base' ? ANSI.baseBlue : ANSI.unichainPink;
  const chainText = paint(chainColor, event.chainLabel);

  switch (event.kind) {
    case 'paid':
      return `${event.persona} · ${chainText} · ${paint(ANSI.aqua, `paid ${formatAtomicUsdc(event.amount)} USDC`)} · ${shortHash(event.txHash)}`;
    case 'failed':
      return `${event.persona} · ${chainText} · ${paint(ANSI.red, `failed (${event.reason})`)}`;
    case 'funder':
      return `funder · ${chainText} · balance ${formatAtomicUsdc(event.balance)} USDC · needed ${formatAtomicUsdc(event.needed)} USDC`;
    case 'funded':
      return `${event.persona} · ${chainText} · ${paint(ANSI.aqua, `funded ${formatAtomicUsdc(event.amount)} USDC`)} · ${shortHash(event.txHash)}`;
    case 'funding-skipped':
      return `${event.persona} · ${chainText} · ${paint(ANSI.aqua, `already funded (${formatAtomicUsdc(event.balance)} USDC)`)}`;
  }
}

export function parseSwarmArgs(argv: string[]): SwarmCliOptions {
  const options: SwarmCliOptions = {
    plan: 'base:10,unichain:1',
    fund: false,
    out: 'swarm-run.json',
    seed: 402,
    help: false,
  };
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') continue;
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--fund') {
      options.fund = true;
      continue;
    }
    if (token === '--sequential') {
      options.sequential = true;
      continue;
    }
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      const next = args[++i];
      if (next === undefined || next.startsWith('--'))
        throw new Error(`Missing value for ${flag}`);
      return next;
    };
    switch (flag) {
      case '--plan':
        options.plan = takeValue();
        break;
      case '--amount':
        options.amount = parseAtomicUsdc(takeValue());
        break;
      case '--out': {
        const out = takeValue().trim();
        if (!out) throw new Error('Expected non-empty path for --out');
        options.out = out;
        break;
      }
      case '--seed': {
        const rawSeed = takeValue().trim();
        if (!/^-?\d+$/.test(rawSeed))
          throw new Error(`Invalid integer seed: "${rawSeed}"`);
        const parsed = Number(rawSeed);
        if (!Number.isSafeInteger(parsed))
          throw new Error(`Seed out of safe integer range: "${rawSeed}"`);
        options.seed = parsed;
        break;
      }
      case '--url':
        options.url = takeValue().trim();
        break;
      case '--delay': {
        const rawDelay = takeValue().trim();
        if (!/^\d+$/.test(rawDelay))
          throw new Error(`Invalid delay ms: "${rawDelay}"`);
        options.delayMs = Number(rawDelay);
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }
  return options;
}

export function resolveChainAlias(
  alias: string,
  deployment: PooledDeployment,
): { key: ChainKey; label: 'Base' | 'Unichain'; chainId: number } {
  const baseRoute = deployment.routes[0];
  const unichainRoute = deployment.routes[1];
  if (!baseRoute || !unichainRoute)
    throw new Error('Deployment requires both Base and Unichain routes');
  const normalized = alias.trim().toLowerCase();
  if (
    normalized === 'base' ||
    normalized === 'base-sepolia' ||
    normalized === 'basesepolia' ||
    normalized === 'base-local' ||
    normalized === String(baseRoute.chainId)
  )
    return { key: 'base', label: 'Base', chainId: baseRoute.chainId };
  if (
    normalized === 'unichain' ||
    normalized === 'unichain-sepolia' ||
    normalized === 'unichainsepolia' ||
    normalized === 'unichain-local' ||
    normalized === String(unichainRoute.chainId)
  )
    return {
      key: 'unichain',
      label: 'Unichain',
      chainId: unichainRoute.chainId,
    };
  throw new Error(`Unsupported chain alias: "${alias}"`);
}

export function parsePlan(
  spec: string,
  deployment: PooledDeployment,
): SwarmPlanEntry[] {
  const parts = spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length)
    throw new Error('Expected at least one <chain>:<count> entry in --plan');
  const seen = new Set<number>();
  return parts.map((part) => {
    const colon = part.indexOf(':');
    if (colon <= 0 || colon === part.length - 1)
      throw new Error(`Invalid plan entry "${part}"; expected <chain>:<count>`);
    const alias = part.slice(0, colon);
    const countRaw = part.slice(colon + 1).trim();
    if (!/^[1-9]\d*$/.test(countRaw))
      throw new Error(`Invalid buyer count in "${part}"`);
    const count = Number(countRaw);
    if (!Number.isSafeInteger(count))
      throw new Error(`Buyer count too large in "${part}"`);
    const resolved = resolveChainAlias(alias, deployment);
    if (seen.has(resolved.chainId))
      throw new Error(`Duplicate chain "${resolved.label}" in --plan`);
    seen.add(resolved.chainId);
    return { ...resolved, count };
  });
}

export function deriveSwarmBuyers(
  mnemonic: string,
  plan: SwarmPlanEntry[],
): SwarmBuyer[] {
  const normalized = mnemonic.trim();
  if (!normalized) throw new Error('SWARM_MNEMONIC is required');
  const total = plan.reduce((sum, entry) => sum + entry.count, 0);
  const padWidth = Math.max(2, String(total).length);
  const buyers: SwarmBuyer[] = [];
  let hdIndex = 0;
  for (const entry of plan) {
    for (let i = 0; i < entry.count; i++) {
      const account = mnemonicToAccount(normalized, { addressIndex: hdIndex });
      const rawKey = account.getHdKey().privateKey;
      if (!rawKey) throw new Error(`Missing HD key for index ${hdIndex}`);
      buyers.push({
        persona: `research-bot-${String(hdIndex + 1).padStart(padWidth, '0')}`,
        hdIndex,
        address: account.address,
        privateKey: toHex(rawKey),
        chainKey: entry.key,
        chainLabel: entry.label,
        chainId: entry.chainId,
      });
      hdIndex++;
    }
  }
  return buyers;
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeStaggerDelays(
  count: number,
  seed: number,
  minMs = 300,
  maxMs = 800,
): number[] {
  if (minMs < 0 || maxMs < minMs) throw new Error('Invalid stagger bounds');
  const rng = createSeededRng(seed);
  const delays: number[] = [];
  let cumulative = 0;
  for (let i = 0; i < count; i++) {
    if (i === 0) {
      delays.push(0);
      continue;
    }
    const gap = minMs + Math.floor(rng() * (maxMs - minMs + 1));
    cumulative += gap;
    delays.push(cumulative);
  }
  return delays;
}

export function extractMerchantId(resourceUrl: string): Hex {
  const url = new URL(resourceUrl);
  const match = /^\/merchants\/(0x[0-9a-fA-F]{64})\/report$/.exec(
    url.pathname.replace(/^\/api\/v02(?=\/)/, ''),
  );
  if (!match?.[1])
    throw new Error(
      'RESOURCE_URL must point to /merchants/<merchantId>/report',
    );
  return match[1].toLowerCase() as Hex;
}

export async function inspectChallenge(
  resourceUrl: string,
  plan: SwarmPlanEntry[],
  expectedAmount?: bigint,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  expectedAmount: bigint;
  requirementsByChainId: Map<number, PaymentRequirements>;
}> {
  const response = await fetchImpl(resourceUrl, {
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.text().catch(() => '')).trim();
  if (response.status !== 402)
    throw new Error(
      `Expected 402 Payment Required challenge from ${resourceUrl}, got HTTP ${response.status}${body ? `: ${body.slice(0, 160)}` : ''}`,
    );
  const header = response.headers.get('payment-required');
  if (!header) throw new Error('402 response missing PAYMENT-REQUIRED header');
  const required = decodePaymentRequiredHeader(header);
  const requirementsByChainId = new Map<number, PaymentRequirements>();
  let resolvedAmount = expectedAmount;

  for (const entry of plan) {
    const network = `eip155:${entry.chainId}`;
    const requirement = required.accepts.find(
      (option) => option.network === network,
    );
    if (!requirement)
      throw new Error(
        `Merchant 402 challenge does not accept ${entry.label} (${network})`,
      );
    const challengeAmount = parseAtomicUsdc(requirement.amount);
    if (resolvedAmount === undefined) {
      resolvedAmount = challengeAmount;
    } else if (challengeAmount !== resolvedAmount) {
      throw new Error(
        `Price mismatch on ${entry.label} (${network}): expected ${resolvedAmount} atomic USDC (${formatAtomicUsdc(resolvedAmount)} USDC), challenge requires ${challengeAmount} atomic USDC (${formatAtomicUsdc(challengeAmount)} USDC)`,
      );
    }
    requirementsByChainId.set(entry.chainId, requirement);
  }
  if (resolvedAmount === undefined)
    throw new Error('Unable to determine expected payment amount');
  return { expectedAmount: resolvedAmount, requirementsByChainId };
}

async function fundSwarmBuyers(params: {
  funderKey: Hex;
  buyers: SwarmBuyer[];
  plan: SwarmPlanEntry[];
  requiredAmount: bigint;
  deployment: PooledDeployment;
  clients: ReadonlyMap<number, PublicClient>;
  chains: ReadonlyMap<number, Chain>;
  log: (line: string) => void;
  useColor: boolean;
}) {
  const {
    funderKey,
    buyers,
    plan,
    requiredAmount,
    deployment,
    clients,
    chains,
    log,
    useColor,
  } = params;
  const funder = privateKeyToAccount(funderKey);

  type ChainFundingPlan = {
    entry: SwarmPlanEntry;
    token: Address;
    client: PublicClient;
    chain: Chain;
    deficits: { buyer: SwarmBuyer; balance: bigint; deficit: bigint }[];
  };

  const chainPlans: ChainFundingPlan[] = [];
  for (const entry of plan) {
    const route = deployment.routes.find((r) => r.chainId === entry.chainId);
    const client = clients.get(entry.chainId);
    const chain = chains.get(entry.chainId);
    if (!route || !client || !chain)
      throw new Error(`Missing chain configuration for ${entry.label}`);
    const chainBuyers = buyers.filter((b) => b.chainId === entry.chainId);
    const [funderBalance, buyerBalances] = await Promise.all([
      client.readContract({
        address: route.token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [funder.address],
      }),
      Promise.all(
        chainBuyers.map((buyer) =>
          client.readContract({
            address: route.token,
            abi: erc20Abi,
            functionName: 'balanceOf',
            args: [buyer.address],
          }),
        ),
      ),
    ]);
    const deficits = chainBuyers.map((buyer, idx) => {
      const balance = buyerBalances[idx]!;
      const deficit = requiredAmount > balance ? requiredAmount - balance : 0n;
      return { buyer, balance, deficit };
    });
    const needed = deficits.reduce((sum, item) => sum + item.deficit, 0n);
    log(
      formatSwarmLine(
        {
          kind: 'funder',
          chainKey: entry.key,
          chainLabel: entry.label,
          balance: funderBalance,
          needed,
        },
        useColor,
      ),
    );
    if (funderBalance < needed)
      throw new Error(
        `Insufficient funder USDC on ${entry.label}: balance ${formatAtomicUsdc(funderBalance)} USDC, needed ${formatAtomicUsdc(needed)} USDC`,
      );
    if (needed > 0n) {
      const nativeBalance = await client.getBalance({
        address: funder.address,
      });
      if (nativeBalance === 0n)
        throw new Error(
          `Funder ${funder.address} needs native gas on ${entry.label} to transfer USDC`,
        );
    }
    chainPlans.push({
      entry,
      token: route.token,
      client,
      chain,
      deficits,
    });
  }

  await Promise.all(
    chainPlans.map(async ({ entry, token, client, chain, deficits }) => {
      const wallet = createWalletClient({
        account: funder,
        chain,
        transport: http(chain.rpcUrls.default.http[0]),
      });
      for (const { buyer, balance, deficit } of deficits) {
        if (deficit === 0n) {
          log(
            formatSwarmLine(
              {
                kind: 'funding-skipped',
                persona: buyer.persona,
                chainKey: entry.key,
                chainLabel: entry.label,
                balance,
              },
              useColor,
            ),
          );
          continue;
        }
        const txHash = await wallet.writeContract({
          address: token,
          abi: erc20Abi,
          functionName: 'transfer',
          args: [buyer.address, deficit],
        });
        const receipt = await client.waitForTransactionReceipt({
          hash: txHash,
          timeout: 60_000,
        });
        if (receipt.status !== 'success')
          throw new Error(
            `Funding transfer reverted for ${buyer.persona} on ${entry.label}: ${txHash}`,
          );
        log(
          formatSwarmLine(
            {
              kind: 'funded',
              persona: buyer.persona,
              chainKey: entry.key,
              chainLabel: entry.label,
              amount: deficit,
              txHash,
            },
            useColor,
          ),
        );
      }
    }),
  );
}

function endpointFallbackLoader(resourceUrl: string) {
  const endpointUrl = resourceUrl.replace(/\/report$/, '/endpoint');
  return async () => {
    const res = await fetch(endpointUrl, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok)
      throw new Error(
        `Failed to load merchant endpoint metadata (${res.status})`,
      );
    const data = (await res.json()) as SignedMerchantEndpoint | null;
    if (!data) throw new Error('Merchant endpoint document not published');
    return data;
  };
}

function buildExpectedPayment(
  option: PooledAcceptanceOption,
  expectedAmount: bigint,
): ExpectedPayment {
  return {
    asset: option.asset,
    payTo: option.payTo,
    maximum: expectedAmount,
    exact: true,
    domain: option.extra,
    scope: option.extra,
  };
}

export interface SwarmRunDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  useColor?: boolean;
  minStaggerMs?: number;
  maxStaggerMs?: number;
  loadContext?: (
    env: Record<string, string | undefined>,
    resourceUrl: string,
    merchantId: Hex,
  ) => Promise<{
    deployment: PooledDeployment;
    clients: ReadonlyMap<number, PublicClient>;
    chains: ReadonlyMap<number, Chain>;
    accepts: PooledAcceptanceOption[];
  }>;
  executePurchase?: (params: {
    url: string;
    buyer: SwarmBuyer;
    expected: ExpectedPayment;
  }) => Promise<Response>;
}

export async function runSwarm(
  options: SwarmCliOptions,
  deps: SwarmRunDeps = {},
): Promise<SwarmRunSummary> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? ((line: string) => console.log(line));
  const useColor = deps.useColor ?? !env.NO_COLOR;
  const resourceUrl = options.url ?? env.RESOURCE_URL;
  if (!resourceUrl)
    throw new Error('Set RESOURCE_URL or pass --url to a merchant report URL');
  const mnemonic = env.SWARM_MNEMONIC;
  if (!mnemonic) throw new Error('Set SWARM_MNEMONIC in the environment');
  if (options.fund) {
    const funderKey = env.FUNDER_PRIVATE_KEY;
    if (!funderKey || !/^0x[0-9a-fA-F]{64}$/.test(funderKey))
      throw new Error('Set valid FUNDER_PRIVATE_KEY when using --fund');
  }

  const merchantId = extractMerchantId(resourceUrl);
  const context = deps.loadContext
    ? await deps.loadContext(env, resourceUrl, merchantId)
    : await (async () => {
        const serviceEnv = await pooledServiceEnvironment(
          {
            ...env,
            POOLED_ENDPOINT_DIRECTORY: env.POOLED_ENDPOINT_DIRECTORY || '.',
          },
          (path) => readFile(path, 'utf8'),
          false,
        );
        if (
          serviceEnv.deployment.release !== 'local-v02-001' &&
          env.ALLOW_TESTNET_PURCHASE !== 'yes'
        )
          throw new Error(
            'Set ALLOW_TESTNET_PURCHASE=yes for public testnet purchases',
          );
        const loadEndpoint = env.POOLED_ENDPOINT_DIRECTORY
          ? serviceEnv.loadEndpoint
          : endpointFallbackLoader(resourceUrl);
        const acceptance = new PooledAcceptance(
          serviceEnv.deployment,
          serviceEnv.clients,
          loadEndpoint,
          () => undefined,
        );
        const { accepts } = await acceptance.read(merchantId);
        return {
          deployment: serviceEnv.deployment,
          clients: serviceEnv.clients,
          chains: serviceEnv.chains,
          accepts,
        };
      })();

  const plan = parsePlan(options.plan, context.deployment);
  const buyers = deriveSwarmBuyers(mnemonic, plan);
  const { expectedAmount, requirementsByChainId } = await inspectChallenge(
    resourceUrl,
    plan,
    options.amount,
    fetchImpl,
  );

  const expectedByChainId = new Map<number, ExpectedPayment>();
  for (const entry of plan) {
    const network = `eip155:${entry.chainId}` as const;
    const option = context.accepts.find((item) => item.network === network);
    if (!option)
      throw new Error(
        `Merchant acceptance unavailable for ${entry.label} (${network})`,
      );
    const challengeReq = requirementsByChainId.get(entry.chainId)!;
    if (
      challengeReq.asset.toLowerCase() !== option.asset.toLowerCase() ||
      challengeReq.payTo.toLowerCase() !== option.payTo.toLowerCase()
    )
      throw new Error(
        `402 challenge asset/payTo mismatch on ${entry.label} (${network})`,
      );
    expectedByChainId.set(
      entry.chainId,
      buildExpectedPayment(option, expectedAmount),
    );
  }

  if (options.fund) {
    await fundSwarmBuyers({
      funderKey: env.FUNDER_PRIVATE_KEY as Hex,
      buyers,
      plan,
      requiredAmount: expectedAmount,
      deployment: context.deployment,
      clients: context.clients,
      chains: context.chains,
      log,
      useColor,
    });
  }

  const delays = computeStaggerDelays(
    buyers.length,
    options.seed,
    deps.minStaggerMs ?? 300,
    deps.maxStaggerMs ?? 800,
  );
  const startedAt = new Date().toISOString();
  const executePurchase =
    deps.executePurchase ??
    (({ url, buyer, expected }) =>
      buyReport(url, buyer.chainId, buyer.privateKey, expected));

  const recordFailure = (
    buyer: SwarmBuyer,
    status: number | null,
    txHash: Hex | null,
    reason: string,
  ): SwarmPaymentRecord => {
    log(
      formatSwarmLine(
        {
          kind: 'failed',
          persona: buyer.persona,
          chainKey: buyer.chainKey,
          chainLabel: buyer.chainLabel,
          reason,
        },
        useColor,
      ),
    );
    return {
      persona: buyer.persona,
      hdIndex: buyer.hdIndex,
      address: buyer.address,
      chain: buyer.chainKey,
      chainId: buyer.chainId,
      amount: expectedAmount.toString(),
      status,
      txHash,
      ok: false,
      error: reason,
    };
  };

  const runBuyer = async (
    buyer: SwarmBuyer,
    index: number,
  ): Promise<SwarmPaymentRecord> => {
    const waitMs = options.sequential
      ? index > 0
        ? (options.delayMs ?? 300)
        : 0
      : (delays[index] ?? 0);
    if (waitMs > 0) await delay(waitMs);
    const expected = expectedByChainId.get(buyer.chainId)!;
    try {
      // Single attempt per buyer: never retry after creating/sending an authorization.
      const response = await executePurchase({
        url: resourceUrl,
        buyer,
        expected,
      });
      const body = (await response.text().catch(() => '')).trim();
      if (!response.ok) {
        return recordFailure(
          buyer,
          response.status,
          null,
          body
            ? `HTTP ${response.status}: ${body.slice(0, 160)}`
            : `HTTP ${response.status}`,
        );
      }
      const header = response.headers.get('payment-response');
      if (!header) {
        return recordFailure(
          buyer,
          response.status,
          null,
          'missing settlement receipt',
        );
      }
      const settlement = decodePaymentResponseHeader(header);
      if (
        !settlement.success ||
        !isHash(settlement.transaction) ||
        settlement.network !== `eip155:${buyer.chainId}`
      ) {
        return recordFailure(
          buyer,
          response.status,
          isHash(settlement.transaction) ? settlement.transaction : null,
          settlement.errorReason ?? 'invalid settlement receipt',
        );
      }
      log(
        formatSwarmLine(
          {
            kind: 'paid',
            persona: buyer.persona,
            chainKey: buyer.chainKey,
            chainLabel: buyer.chainLabel,
            amount: expectedAmount,
            txHash: settlement.transaction,
          },
          useColor,
        ),
      );
      return {
        persona: buyer.persona,
        hdIndex: buyer.hdIndex,
        address: buyer.address,
        chain: buyer.chainKey,
        chainId: buyer.chainId,
        amount: expectedAmount.toString(),
        status: response.status,
        txHash: settlement.transaction,
        ok: true,
      };
    } catch (error) {
      return recordFailure(
        buyer,
        null,
        null,
        error instanceof Error ? error.message : 'payment failed',
      );
    }
  };

  const results: SwarmPaymentRecord[] = [];
  if (options.sequential) {
    for (let i = 0; i < buyers.length; i++) {
      results.push(await runBuyer(buyers[i]!, i));
    }
  } else {
    results.push(...(await Promise.all(buyers.map(runBuyer))));
  }

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  const summary: SwarmRunSummary = {
    resourceUrl,
    expectedAmount: expectedAmount.toString(),
    seed: options.seed,
    startedAt,
    finishedAt: new Date().toISOString(),
    total: results.length,
    succeeded,
    failed,
    results,
  };
  await mkdir(dirname(options.out), { recursive: true });
  await writeFile(options.out, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  return summary;
}

function usage() {
  return [
    'Usage: demo-swarm [--plan base:10,unichain:1] [--amount <atomic>] [--fund] [--sequential] [--delay <ms>] [--out swarm-run.json] [--seed 402]',
    '',
    'Required env: RESOURCE_URL, POOLED_DEPLOYMENT, SWARM_MNEMONIC',
    'Optional env: POOLED_ENDPOINT_DIRECTORY, FUNDER_PRIVATE_KEY (with --fund), ALLOW_TESTNET_PURCHASE=yes',
  ].join('\n');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  (async () => {
    const options = parseSwarmArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    const summary = await runSwarm(options);
    if (summary.failed > 0) process.exitCode = 1;
  })().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
