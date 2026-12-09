import {
  createPublicClient,
  defineChain,
  http,
  domainSeparator,
  encodeAbiParameters,
  keccak256,
  zeroAddress,
  getAddress,
  isAddressEqual,
  isHash,
  parseAbi,
  verifyMessage,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { baseSepolia, reactiveTestnet, unichainSepolia } from 'viem/chains';
import { PURCHASE_AMOUNT } from '../protocol.js';
import { pooledAbis } from './abis.js';
import rawTestnetDeployment from './pooled-testnet-004.json' with { type: 'json' };

export interface PooledMerchant {
  merchantId: Hex;
  participantId: Hex;
  owner: Address;
}

export interface PooledRoute {
  chainId: number;
  startBlock: string;
  token: Address;
  decimals: number;
  router: Address;
  callbackProxy: Address;
  poolVault: Address;
  correctiveVault: Address;
  merchantVaults: { merchantId: Hex; vault: Address }[];
}

export interface PooledDeployment {
  protocolVersion: '0.2';
  release:
    | 'local-v02-001'
    | 'pooled-testnet-002'
    | 'pooled-testnet-003'
    | 'pooled-testnet-004';
  deploymentId: Hex;
  operator: Address;
  coordinator: {
    chainId: number;
    address: Address;
    automator?: Address;
    mandates: Address;
    system: Address;
    startBlock: string;
  };
  pool: { poolId: Hex; shareRegister: Address };
  merchants: PooledMerchant[];
  providers: Address[];
  correctiveParticipant: Pick<PooledMerchant, 'participantId' | 'owner'>;
  routes: PooledRoute[];
}

export const pooledTestnetChains = [
  baseSepolia,
  unichainSepolia,
  reactiveTestnet,
] as const;
const testnetTokens = [
  '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  '0x31d0220469e10c4E71834a79b1f276d740d3768F',
] as const;

export function derivedPooledMerchant(
  deploymentId: Hex,
  owner: Address,
): PooledMerchant {
  const merchantId = keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'address' }],
      [deploymentId, owner],
    ),
  );
  return { merchantId, participantId: merchantId, owner: getAddress(owner) };
}

export function isValidEndpointId(v: string): boolean {
  return (
    typeof v === 'string' &&
    /^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(v) &&
    !v.includes('..')
  );
}

export function isPositiveUint256(v: string): boolean {
  return (
    typeof v === 'string' &&
    /^[1-9][0-9]{0,77}$/.test(v) &&
    BigInt(v) < 2n ** 256n
  );
}

export interface EndpointPricingPolicy {
  defaultAmount?: string;
  allowDynamicPricing?: boolean;
  minAmount?: string;
  maxAmount?: string;
  allowedEndpoints?: string[];
}

export interface MerchantEndpoint {
  deploymentId: Hex;
  merchantId: Hex;
  endpointId: string;
  owner?: Address;
  revision: string;
  issuedAt: string;
  expiresAt: string;
  acceptedChainIds: number[];
  treasury?: {
    policyRevision: string;
    destinationsInPreferenceOrder: number[];
    allowRetainLocally: boolean;
  };
  pricing?: EndpointPricingPolicy;
}

export interface SignedMerchantEndpoint {
  document: MerchantEndpoint;
  signature: Hex;
}

export function merchantEndpointMessage(d: MerchantEndpoint) {
  return JSON.stringify([
    'Reactive402 Merchant Endpoint v2',
    d.deploymentId.toLowerCase(),
    d.merchantId.toLowerCase(),
    d.endpointId,
    d.revision,
    d.issuedAt,
    d.expiresAt,
    d.acceptedChainIds,
    ...(d.owner ? [d.owner.toLowerCase()] : []),
    d.treasury
      ? [
          d.treasury.policyRevision,
          d.treasury.destinationsInPreferenceOrder,
          d.treasury.allowRetainLocally,
        ]
      : null,
    ...(d.pricing !== undefined
      ? [
          [
            d.pricing.defaultAmount ?? null,
            Boolean(d.pricing.allowDynamicPricing),
            d.pricing.minAmount ?? null,
            d.pricing.maxAmount ?? null,
            d.pricing.allowedEndpoints ?? null,
          ],
        ]
      : []),
  ]);
}

const uint = (x: string) =>
  typeof x === 'string' &&
  /^(0|[1-9][0-9]{0,77})$/.test(x) &&
  BigInt(x) < 2n ** 256n;

function isValidPricingPolicy(p: EndpointPricingPolicy): boolean {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return false;
  if (p.defaultAmount !== undefined && !isPositiveUint256(p.defaultAmount))
    return false;
  if (
    p.allowDynamicPricing !== undefined &&
    typeof p.allowDynamicPricing !== 'boolean'
  )
    return false;
  if (!p.allowDynamicPricing) {
    return (
      p.minAmount === undefined &&
      p.maxAmount === undefined &&
      p.allowedEndpoints === undefined
    );
  }
  if (p.minAmount !== undefined && !isPositiveUint256(p.minAmount))
    return false;
  if (p.maxAmount !== undefined && !isPositiveUint256(p.maxAmount))
    return false;
  if (
    p.minAmount !== undefined &&
    p.maxAmount !== undefined &&
    BigInt(p.minAmount) > BigInt(p.maxAmount)
  )
    return false;
  if (
    p.defaultAmount !== undefined &&
    p.minAmount !== undefined &&
    BigInt(p.defaultAmount) < BigInt(p.minAmount)
  )
    return false;
  if (
    p.defaultAmount !== undefined &&
    p.maxAmount !== undefined &&
    BigInt(p.defaultAmount) > BigInt(p.maxAmount)
  )
    return false;
  if (p.allowedEndpoints !== undefined) {
    if (
      !Array.isArray(p.allowedEndpoints) ||
      p.allowedEndpoints.length > 64 ||
      !p.allowedEndpoints.every(isValidEndpointId) ||
      new Set(p.allowedEndpoints).size !== p.allowedEndpoints.length
    )
      return false;
  }
  return true;
}

export async function authorizeMerchantEndpoint(
  deployment: PooledDeployment,
  merchant: PooledMerchant,
  record: SignedMerchantEndpoint,
  now: bigint,
) {
  const d = record.document;
  const validChains = (chains: number[]) =>
    Array.isArray(chains) &&
    new Set(chains).size === chains.length &&
    chains.every((chain) => deployment.routes.some((r) => r.chainId === chain));
  if (
    d.deploymentId.toLowerCase() !== deployment.deploymentId.toLowerCase() ||
    d.merchantId.toLowerCase() !== merchant.merchantId.toLowerCase() ||
    (d.owner !== undefined && !isAddressEqual(d.owner, merchant.owner)) ||
    !isValidEndpointId(d.endpointId) ||
    ![d.revision, d.issuedAt, d.expiresAt].every(uint) ||
    d.revision === '0' ||
    BigInt(d.issuedAt) > now ||
    BigInt(d.expiresAt) <= now ||
    !validChains(d.acceptedChainIds) ||
    (d.treasury &&
      (!uint(d.treasury.policyRevision) ||
        !validChains(d.treasury.destinationsInPreferenceOrder) ||
        typeof d.treasury.allowRetainLocally !== 'boolean')) ||
    (d.pricing !== undefined && !isValidPricingPolicy(d.pricing)) ||
    !(await verifyMessage({
      address: merchant.owner,
      message: merchantEndpointMessage(d),
      signature: record.signature,
    }))
  )
    throw new Error('Merchant endpoint document failed authorization');
  return d;
}

const tokenAbi = parseAbi([
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);
const vaultAbi = parseAbi([
  'function owner() view returns (address)',
  'function token() view returns (address)',
  'function router() view returns (address)',
]);
export function pooledMerchantVault(route: PooledRoute, merchantId: Hex) {
  const binding = route.merchantVaults.find(
    (v) => v.merchantId.toLowerCase() === merchantId.toLowerCase(),
  );
  if (!binding) throw new Error('Merchant vault missing from deployment');
  return binding.vault;
}

export interface PooledAcceptanceOption {
  scheme: 'exact';
  network: `eip155:${number}`;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: {
    name: string;
    version: string;
    revision: string;
    deploymentId: Hex;
    merchantId: Hex;
    endpointId: string;
  };
}

type ReadyBinding = {
  vault: Address;
  name: string;
  observation: {
    chainId: number;
    blockNumber: string;
    blockHash: Hex;
    timestamp: string;
  };
};

const READY_CACHE_TTL_MS = 10_000;

export class PooledAcceptance {
  private readonly verifiedChains = new Map<number, { name: string }>();
  private readonly verifiedVaults = new Map<
    string,
    { vault: Address; owner: Address }
  >();
  private readonly readyCache = new Map<
    string,
    { expiresAt: number; value: ReadyBinding }
  >();

  constructor(
    readonly deployment: PooledDeployment,
    readonly clients: ReadonlyMap<number, PublicClient>,
    readonly load: (merchantId: Hex) => Promise<SignedMerchantEndpoint>,
    readonly recordRevision: (
      key: string,
      revision: string,
      message: string,
    ) => void | Promise<void>,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly readyCacheTtlMs: number = READY_CACHE_TTL_MS,
  ) {}

  async configuration(merchantId: Hex, record?: SignedMerchantEndpoint) {
    const { coordinator, deploymentId } = this.deployment;
    const signed = record ?? (await this.load(merchantId));
    const known = this.deployment.merchants.find(
      (m) => m.merchantId.toLowerCase() === merchantId.toLowerCase(),
    );
    const merchant =
      known ??
      (signed.document.owner &&
        derivedPooledMerchant(deploymentId, signed.document.owner));
    if (
      !merchant ||
      merchant.merchantId.toLowerCase() !== merchantId.toLowerCase()
    )
      throw new Error('Merchant identity mismatch');
    const wall = BigInt(Math.floor(Date.now() / 1000));
    let now = wall;
    if (known) {
      const client = this.clients.get(coordinator.chainId);
      if (!client || (await client.getChainId()) !== coordinator.chainId)
        throw new Error('Wrong coordinator chain');
      const registry = {
        abi: pooledAbis.PooledCoordinator,
        address: coordinator.address,
      } as const;
      const [block, actualId, binding] = await Promise.all([
        client.getBlock(),
        client.readContract({ ...registry, functionName: 'deploymentId' }),
        client.readContract({
          ...registry,
          functionName: 'merchants',
          args: [merchant.merchantId],
        }),
      ]);
      if (
        actualId !== deploymentId ||
        binding[0] !== merchant.participantId ||
        !isAddressEqual(binding[1], merchant.owner)
      )
        throw new Error('Coordinator merchant binding mismatch');
      if (block.timestamp > now) now = block.timestamp;
    }
    const document = await authorizeMerchantEndpoint(
      this.deployment,
      merchant,
      signed,
      now,
    );
    if (record) {
      const suffix = `:${merchant.merchantId.toLowerCase()}`;
      for (const key of this.readyCache.keys()) {
        if (key.endsWith(suffix)) this.readyCache.delete(key);
      }
    }
    if (!known && record) {
      const checks = await Promise.all(
        this.deployment.routes.map(
          async (route) =>
            [
              route.chainId,
              await this.ready(route, merchant).catch(() => null),
            ] as const,
        ),
      );
      if (
        !checks.some(([, binding]) => binding) ||
        document.acceptedChainIds.some(
          (id) =>
            !checks.find(([chainId, binding]) => chainId === id && binding),
        )
      )
        throw new Error(
          'Open a canonical merchant vault on each accepted chain first',
        );
    }
    return { merchant, document };
  }

  async published(merchantId: Hex) {
    const { merchant, document } = await this.configuration(merchantId);
    const { deploymentId } = this.deployment;
    await this.recordRevision(
      [deploymentId, merchant.merchantId, document.endpointId].join(':'),
      document.revision,
      merchantEndpointMessage(document),
    );
    return { merchant, document };
  }

  async read(merchantId: Hex) {
    const { merchant, document } = await this.published(merchantId);
    const { deploymentId } = this.deployment;
    const readiness = await Promise.all(
      this.deployment.routes.map(async (route) => {
        const binding = await this.ready(route, merchant).catch(() => null);
        const observation = binding?.observation ?? null;
        const accepted = document.acceptedChainIds.includes(route.chainId);
        const option: PooledAcceptanceOption | null =
          binding && accepted
            ? {
                scheme: 'exact',
                network: `eip155:${route.chainId}`,
                amount:
                  document.pricing?.defaultAmount ?? PURCHASE_AMOUNT.toString(),
                asset: route.token,
                payTo: binding.vault,
                maxTimeoutSeconds: 300,
                extra: {
                  name: binding.name,
                  version: '2',
                  revision: document.revision,
                  merchantId: merchant.merchantId,
                  deploymentId,
                  endpointId: document.endpointId,
                },
              }
            : null;
        return { chainId: route.chainId, observation, accepted, option };
      }),
    );
    return {
      merchantId: merchant.merchantId,
      endpointId: document.endpointId,
      document,
      readiness: readiness.map(({ chainId, observation, accepted }) => ({
        chainId,
        observation,
        accepted,
      })),
      accepts: readiness.flatMap(({ option }) => (option ? [option] : [])),
      ...(document.pricing ? { pricing: document.pricing } : {}),
    };
  }

  private async verifyChain(
    route: PooledRoute,
    client: PublicClient,
    blockNumber: bigint,
  ): Promise<{ name: string } | null> {
    const cached = this.verifiedChains.get(route.chainId);
    if (cached) return cached;
    const { coordinator, deploymentId } = this.deployment;
    const router = {
      abi: pooledAbis.PooledRouter,
      address: route.router,
      blockNumber,
    };
    const token = { abi: tokenAbi, address: route.token, blockNumber };
    const [routerDeployment, asset, coord, coordChain, name, decimals, domain] =
      await Promise.all([
        client.readContract({ ...router, functionName: 'deploymentId' }),
        client.readContract({ ...router, functionName: 'token' }),
        client.readContract({ ...router, functionName: 'coordinator' }),
        client.readContract({ ...router, functionName: 'coordinatorChainId' }),
        client.readContract({ ...token, functionName: 'name' }),
        client.readContract({ ...token, functionName: 'decimals' }),
        client.readContract({ ...token, functionName: 'DOMAIN_SEPARATOR' }),
      ]);
    if (
      routerDeployment !== deploymentId ||
      !isAddressEqual(asset, route.token) ||
      !isAddressEqual(coord, coordinator.address) ||
      coordChain !== BigInt(coordinator.chainId) ||
      name !==
        (this.deployment.release === 'local-v02-001' ? 'USD Coin' : 'USDC') ||
      decimals !== 6 ||
      domain !==
        domainSeparator({
          domain: {
            name,
            version: '2',
            chainId: route.chainId,
            verifyingContract: route.token,
          },
        })
    )
      return null;
    const verified = { name };
    this.verifiedChains.set(route.chainId, verified);
    return verified;
  }

  private async verifyVault(
    route: PooledRoute,
    merchant: PooledMerchant,
    client: PublicClient,
    blockNumber: bigint,
    cacheKey: string,
  ): Promise<{ vault: Address; owner: Address } | null> {
    const cached = this.verifiedVaults.get(cacheKey);
    if (cached) {
      return isAddressEqual(cached.owner, merchant.owner) ? cached : null;
    }

    const { coordinator } = this.deployment;
    const router = {
      abi: pooledAbis.PooledRouter,
      address: route.router,
      blockNumber,
    };
    const vault = await client.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [merchant.merchantId],
    });
    if (vault === zeroAddress) return null;

    const known = route.merchantVaults.find(
      (v) => v.merchantId === merchant.merchantId,
    );
    const custody = { abi: vaultAbi, address: vault, blockNumber };
    const coordClient = known
      ? this.clients.get(coordinator.chainId)
      : undefined;
    if (known && !coordClient) return null;

    const registry = {
      abi: pooledAbis.PooledCoordinator,
      address: coordinator.address,
    } as const;

    const [bindingOk, owner, vaultToken, vaultRouter] = await Promise.all([
      known
        ? Promise.all([
            coordClient!.readContract({
              ...registry,
              functionName: 'merchantVaults',
              args: [merchant.merchantId, BigInt(route.chainId)],
            }),
            coordClient!.readContract({
              ...registry,
              functionName: 'routes',
              args: [BigInt(route.chainId)],
            }),
          ]).then(
            ([binding, routeBinding]) =>
              isAddressEqual(known.vault, vault) &&
              isAddressEqual(binding, vault) &&
              isAddressEqual(routeBinding[0], route.router) &&
              isAddressEqual(routeBinding[1], route.token),
          )
        : client
            .readContract({
              ...router,
              functionName: 'canonicalMerchant',
              args: [vault],
            })
            .then((canonical) => canonical === merchant.merchantId),
      client.readContract({ ...custody, functionName: 'owner' }),
      client.readContract({ ...custody, functionName: 'token' }),
      client.readContract({ ...custody, functionName: 'router' }),
    ]);

    if (
      !bindingOk ||
      !isAddressEqual(owner, merchant.owner) ||
      !isAddressEqual(vaultToken, route.token) ||
      !isAddressEqual(vaultRouter, route.router)
    )
      return null;

    const verified = { vault: known?.vault ?? vault, owner };
    this.verifiedVaults.set(cacheKey, verified);
    return verified;
  }

  private async ready(
    route: PooledRoute,
    merchant: PooledMerchant,
  ): Promise<ReadyBinding | null> {
    const cacheKey = `${route.chainId}:${merchant.merchantId.toLowerCase()}`;
    const cachedReady = this.readyCache.get(cacheKey);
    if (cachedReady && this.nowMs() < cachedReady.expiresAt) {
      return cachedReady.value;
    }

    const client = this.clients.get(route.chainId);
    if (!client) return null;
    if (
      !this.verifiedChains.has(route.chainId) &&
      (await client.getChainId()) !== route.chainId
    )
      return null;

    const block = await client.getBlock();
    const blockNumber = block.number;
    const chainMeta = await this.verifyChain(route, client, blockNumber);
    if (!chainMeta) return null;

    const verifiedVault = await this.verifyVault(
      route,
      merchant,
      client,
      blockNumber,
      cacheKey,
    );
    if (!verifiedVault) return null;

    const result: ReadyBinding = {
      vault: verifiedVault.vault,
      name: chainMeta.name,
      observation: {
        chainId: route.chainId,
        blockNumber: blockNumber.toString(),
        blockHash: block.hash,
        timestamp: block.timestamp.toString(),
      },
    };
    this.readyCache.set(cacheKey, {
      expiresAt: this.nowMs() + this.readyCacheTtlMs,
      value: result,
    });
    return result;
  }
}

export function parsePooledDeployment(json: string): PooledDeployment {
  const d = JSON.parse(json) as PooledDeployment;
  const local = d.release === 'local-v02-001';
  const [base, uni, reactive] = pooledTestnetChains;
  if (
    d.protocolVersion !== '0.2' ||
    (!local &&
      d.release !== 'pooled-testnet-002' &&
      d.release !== 'pooled-testnet-003' &&
      d.release !== 'pooled-testnet-004') ||
    !isHash(d.deploymentId) ||
    d.coordinator.chainId !== (local ? 31339 : reactive.id) ||
    d.routes.length !== 2 ||
    d.routes[0]?.chainId !== (local ? 31337 : base.id) ||
    d.routes[1]?.chainId !== (local ? 31338 : uni.id) ||
    (!local &&
      (d.merchants.length !== 0 ||
        d.routes.some(
          (r, i) =>
            !isAddressEqual(r.token, testnetTokens[i]!) ||
            r.merchantVaults.length !== 0,
        ))) ||
    new Set(d.merchants.map((m) => m.merchantId.toLowerCase())).size !==
      d.merchants.length ||
    !isHash(d.pool.poolId) ||
    !uint(d.coordinator.startBlock) ||
    d.routes.some((r) => !uint(r.startBlock) || r.decimals !== 6) ||
    d.merchants.some((m) => !isHash(m.merchantId) || !isHash(m.participantId))
  )
    throw new Error('Invalid pooled deployment manifest');
  for (const addr of [
    d.operator,
    d.coordinator.address,
    ...(d.coordinator.automator ? [d.coordinator.automator] : []),
    d.coordinator.system,
    d.coordinator.mandates,
    d.pool.shareRegister,
    d.correctiveParticipant.owner,
    ...d.providers,
    ...d.merchants.map((m) => m.owner),
    ...d.routes.flatMap((r) => [
      r.token,
      r.router,
      r.callbackProxy,
      r.poolVault,
      r.correctiveVault,
      ...d.merchants.map((m) => pooledMerchantVault(r, m.merchantId)),
    ]),
  ])
    getAddress(addr);
  return d;
}

export const pooledTestnetDeployment: PooledDeployment = parsePooledDeployment(
  JSON.stringify(rawTestnetDeployment),
);

export function acceptanceRevisionJournal(
  db: import('node:sqlite').DatabaseSync,
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS acceptance_revisions (id TEXT PRIMARY KEY,revision TEXT NOT NULL,message TEXT NOT NULL)',
  );
  const record = db.prepare(`INSERT INTO acceptance_revisions VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,message=excluded.message
    WHERE length(excluded.revision)>length(acceptance_revisions.revision) OR
      (length(excluded.revision)=length(acceptance_revisions.revision) AND
        (excluded.revision>acceptance_revisions.revision OR
        (excluded.revision=acceptance_revisions.revision AND excluded.message=acceptance_revisions.message)))`);
  return (key: string, revision: string, message: string) => {
    if (record.run(key, revision, message).changes !== 1)
      throw new Error('Merchant endpoint revision replay or conflict');
  };
}

export async function pooledServiceEnvironment(
  env: Record<string, string | undefined>,
  read: (path: string) => Promise<string>,
  requireKeys = true,
  beforePublicRpcRequest?: (chainId: number) => Promise<void>,
) {
  const manifest = env.POOLED_DEPLOYMENT;
  const endpointDirectory = env.POOLED_ENDPOINT_DIRECTORY;
  if (!manifest || !endpointDirectory)
    throw new Error(
      'POOLED_DEPLOYMENT and POOLED_ENDPOINT_DIRECTORY are required',
    );
  const deployment = parsePooledDeployment(await read(manifest));
  const credentials: Record<string, string> = JSON.parse(
    env.POOLED_FACILITATOR_KEYS ?? '{}',
  );
  const keys = new Map(
    (requireKeys ? deployment.merchants : []).map(({ merchantId }) => {
      const key = credentials[merchantId];
      if (!key || key.length < 24)
        throw new Error('Missing scoped facilitator key');
      return [merchantId, key];
    }),
  );
  if (new Set(keys.values()).size !== keys.size)
    throw new Error('Merchant scopes require distinct keys');
  const dynamicKey = requireKeys
    ? env.POOLED_PERMISSIONLESS_FACILITATOR_KEY
    : undefined;
  if (
    requireKeys &&
    ((dynamicKey !== undefined && dynamicKey.length < 24) ||
      (deployment.release !== 'local-v02-001' && !dynamicKey))
  )
    throw new Error(
      'Set a shared permissionless facilitator secret of at least 24 characters',
    );
  const defaultPorts = new Map([
    [31337, 9545],
    [31338, 9546],
    [31339, 9547],
  ]);
  const urls: Record<string, string> = JSON.parse(env.RPC_URLS_JSON ?? '{}');
  const chains = new Map(
    [
      ...deployment.routes.map((r) => r.chainId),
      deployment.coordinator.chainId,
    ].map((id) => {
      const testnet = pooledTestnetChains.find((chain) => chain.id === id);
      const defaults =
        testnet?.rpcUrls.default.http[0] ??
        `http://127.0.0.1:${defaultPorts.get(id)}`;
      const rpcEnv =
        id === baseSepolia.id
          ? env.BASE_SEPOLIA_RPC
          : id === unichainSepolia.id
            ? env.UNICHAIN_RPC
            : env.REACTIVE_RPC;
      const url = new URL(
        urls[id] ?? (testnet ? rpcEnv : undefined) ?? defaults,
      );
      if (
        url.username ||
        url.password ||
        (testnet
          ? url.protocol !== 'https:'
          : url.protocol !== 'http:' ||
            !['127.0.0.1', 'localhost'].includes(url.hostname))
      )
        throw new Error('Invalid pooled service RPC URL');
      return [
        id,
        defineChain({
          id,
          name: testnet?.name ?? 'Local ' + id,
          nativeCurrency: testnet?.nativeCurrency ?? {
            decimals: 18,
            name: 'Ether',
            symbol: 'ETH',
          },
          rpcUrls: { default: { http: [url.href] } },
        }),
      ] as const;
    }),
  );
  const clients = new Map<number, PublicClient>(
    [...chains].map(([id, chain]) => [
      id,
      createPublicClient({
        chain,
        transport: http(undefined, {
          timeout: 10000,
          retryCount: 0,
          ...(beforePublicRpcRequest &&
            deployment.release !== 'local-v02-001' && {
              onFetchRequest: async () => {
                await beforePublicRpcRequest(id);
                return undefined;
              },
            }),
        }),
      }),
    ]),
  );
  return {
    deployment,
    keys,
    dynamicKey,
    clients,
    chains,
    loadEndpoint: async (merchantId: Hex) =>
      JSON.parse(
        await read(endpointDirectory + '/' + merchantId + '.json'),
      ) as SignedMerchantEndpoint,
  };
}
