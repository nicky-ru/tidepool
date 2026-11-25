import {
  createPublicClient,
  defineChain,
  http,
  domainSeparator,
  getAddress,
  isAddressEqual,
  isHash,
  parseAbi,
  verifyMessage,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { PURCHASE_AMOUNT } from '../protocol.js';
import { pooledAbis } from './abis.js';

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
  release: 'local-v02-001';
  deploymentId: Hex;
  operator: Address;
  coordinator: {
    chainId: number;
    address: Address;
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

export interface MerchantEndpoint {
  deploymentId: Hex;
  merchantId: Hex;
  endpointId: 'report';
  revision: string;
  issuedAt: string;
  expiresAt: string;
  acceptedChainIds: number[];
  treasury?: {
    policyRevision: string;
    destinationsInPreferenceOrder: number[];
    allowRetainLocally: boolean;
  };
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
    d.treasury
      ? [
          d.treasury.policyRevision,
          d.treasury.destinationsInPreferenceOrder,
          d.treasury.allowRetainLocally,
        ]
      : null,
  ]);
}

const uint = (x: string) =>
  typeof x === 'string' &&
  /^(0|[1-9][0-9]{0,77})$/.test(x) &&
  BigInt(x) < 2n ** 256n;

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
    d.endpointId !== 'report' ||
    ![d.revision, d.issuedAt, d.expiresAt].every(uint) ||
    d.revision === '0' ||
    BigInt(d.issuedAt) > now ||
    BigInt(d.expiresAt) <= now ||
    !validChains(d.acceptedChainIds) ||
    (d.treasury &&
      (!uint(d.treasury.policyRevision) ||
        !validChains(d.treasury.destinationsInPreferenceOrder) ||
        typeof d.treasury.allowRetainLocally !== 'boolean')) ||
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
    endpointId: 'report';
  };
}

export class PooledAcceptance {
  constructor(
    readonly deployment: PooledDeployment,
    readonly clients: ReadonlyMap<number, PublicClient>,
    readonly load: (merchantId: Hex) => Promise<SignedMerchantEndpoint>,
    readonly recordRevision: (
      key: string,
      revision: string,
      message: string,
    ) => void,
  ) {}

  async configuration(merchantId: Hex, record?: SignedMerchantEndpoint) {
    const merchant = this.deployment.merchants.find(
      (m) => m.merchantId.toLowerCase() === merchantId.toLowerCase(),
    );
    if (!merchant) throw new Error('Merchant is outside selected deployment');
    const { coordinator, deploymentId } = this.deployment;
    const client = this.clients.get(coordinator.chainId);
    if (!client || (await client.getChainId()) !== coordinator.chainId)
      throw new Error('Wrong coordinator chain');
    const abi = pooledAbis.PooledCoordinator;
    const address = coordinator.address;
    const [block, actualId, binding] = await Promise.all([
      client.getBlock({ blockTag: 'latest' }),
      client.readContract({ abi, address, functionName: 'deploymentId' }),
      client.readContract({
        abi,
        address,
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
    const wall = BigInt(Math.floor(Date.now() / 1000));
    const document = await authorizeMerchantEndpoint(
      this.deployment,
      merchant,
      record ?? (await this.load(merchant.merchantId)),
      block.timestamp > wall ? block.timestamp : wall,
    );
    return { merchant, document };
  }

  async read(merchantId: Hex) {
    const { merchant, document } = await this.configuration(merchantId);
    const { deploymentId } = this.deployment;
    this.recordRevision(
      [deploymentId, merchant.merchantId, document.endpointId].join(':'),
      document.revision,
      merchantEndpointMessage(document),
    );
    const readiness = await Promise.all(
      this.deployment.routes.map(async (route) => {
        const payTo = pooledMerchantVault(route, merchantId);
        const observation = await this.ready(route, merchant, payTo).catch(
          () => null,
        );
        const accepted = document.acceptedChainIds.includes(route.chainId);
        const option: PooledAcceptanceOption | null =
          observation && accepted
            ? {
                scheme: 'exact',
                network: `eip155:${route.chainId}`,
                amount: PURCHASE_AMOUNT.toString(),
                asset: route.token,
                payTo,
                maxTimeoutSeconds: 300,
                extra: {
                  name: 'USD Coin',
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
      document,
      readiness: readiness.map(({ chainId, observation, accepted }) => ({
        chainId,
        observation,
        accepted,
      })),
      accepts: readiness.flatMap(({ option }) => (option ? [option] : [])),
    };
  }

  private async ready(
    route: PooledRoute,
    merchant: PooledMerchant,
    vault: Address,
  ) {
    const { coordinator, deploymentId } = this.deployment;
    const client = this.clients.get(route.chainId);
    const coord = this.clients.get(coordinator.chainId)!;
    if (!client || (await client.getChainId()) !== route.chainId) return null;
    const block = await client.getBlock({ blockTag: 'latest' });
    const blockNumber = block.number;
    const router = {
      abi: pooledAbis.PooledRouter,
      address: route.router,
      blockNumber,
    };
    const custody = { abi: vaultAbi, address: vault, blockNumber };
    const registry = {
      abi: pooledAbis.PooledCoordinator,
      address: coordinator.address,
    };
    const token = { abi: tokenAbi, address: route.token, blockNumber };
    const [
      routeBinding,
      merchantBinding,
      routerBinding,
      routerDeployment,
      owner,
      asset,
      vaultRouter,
      name,
      decimals,
      domain,
    ] = await Promise.all([
      coord.readContract({
        ...registry,
        functionName: 'routes',
        args: [BigInt(route.chainId)],
      }),
      coord.readContract({
        ...registry,
        functionName: 'merchantVaults',
        args: [merchant.merchantId, BigInt(route.chainId)],
      }),
      client.readContract({
        ...router,
        functionName: 'merchantVault',
        args: [merchant.merchantId],
      }),
      client.readContract({ ...router, functionName: 'deploymentId' }),
      client.readContract({ ...custody, functionName: 'owner' }),
      client.readContract({ ...custody, functionName: 'token' }),
      client.readContract({ ...custody, functionName: 'router' }),
      client.readContract({ ...token, functionName: 'name' }),
      client.readContract({ ...token, functionName: 'decimals' }),
      client.readContract({ ...token, functionName: 'DOMAIN_SEPARATOR' }),
    ]);
    const expectedDomain = {
      name: 'USD Coin',
      version: '2',
      chainId: route.chainId,
      verifyingContract: route.token,
    };
    if (
      !isAddressEqual(routeBinding[0], route.router) ||
      !isAddressEqual(routeBinding[1], route.token) ||
      !isAddressEqual(merchantBinding, vault) ||
      !isAddressEqual(routerBinding, vault) ||
      routerDeployment !== deploymentId ||
      !isAddressEqual(owner, merchant.owner) ||
      !isAddressEqual(asset, route.token) ||
      !isAddressEqual(vaultRouter, route.router) ||
      name !== 'USD Coin' ||
      decimals !== 6 ||
      domain !== domainSeparator({ domain: expectedDomain })
    )
      return null;
    return {
      chainId: route.chainId,
      blockNumber: blockNumber.toString(),
      blockHash: block.hash,
      timestamp: block.timestamp.toString(),
    };
  }
}

export function parsePooledDeployment(json: string): PooledDeployment {
  const d = JSON.parse(json) as PooledDeployment;
  if (
    d.protocolVersion !== '0.2' ||
    d.release !== 'local-v02-001' ||
    !isHash(d.deploymentId) ||
    d.coordinator.chainId !== 31339 ||
    d.routes.length !== 2 ||
    d.routes[0]?.chainId !== 31337 ||
    d.routes[1]?.chainId !== 31338 ||
    d.merchants.length !== 2 ||
    new Set(d.merchants.map((m) => m.merchantId.toLowerCase())).size !==
      d.merchants.length ||
    !isHash(d.pool.poolId) ||
    !uint(d.coordinator.startBlock) ||
    d.routes.some((r) => !uint(r.startBlock) || r.decimals !== 6) ||
    d.merchants.some((m) => !isHash(m.merchantId) || !isHash(m.participantId))
  )
    throw new Error('Invalid local pooled deployment manifest');
  for (const addr of [
    d.operator,
    d.coordinator.address,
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
  const defaultPorts = new Map([
    [31337, 9545],
    [31338, 9546],
    [31339, 9547],
  ]);
  const urls: Record<string, string> = JSON.parse(env.RPC_URLS_JSON ?? '{}');
  const chains = new Map(
    [...defaultPorts].map(([id, port]) => {
      const url = new URL(urls[id] ?? `http://127.0.0.1:${port}`);
      if (
        url.protocol !== 'http:' ||
        !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.username ||
        url.password
      )
        throw new Error('Pooled service supports local loopback RPC only');
      return [
        id,
        defineChain({
          id,
          name: 'Local ' + id,
          nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' },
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
        transport: http(undefined, { timeout: 10000, retryCount: 0 }),
      }),
    ]),
  );
  return {
    deployment,
    keys,
    clients,
    chains,
    loadEndpoint: async (merchantId: Hex) =>
      JSON.parse(
        await read(endpointDirectory + '/' + merchantId + '.json'),
      ) as SignedMerchantEndpoint,
  };
}
