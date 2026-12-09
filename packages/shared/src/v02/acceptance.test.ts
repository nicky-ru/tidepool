import { describe, expect, it, vi } from 'vitest';
import {
  domainSeparator,
  encodeAbiParameters,
  encodePacked,
  hashTypedData,
  keccak256,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  authorizeMerchantEndpoint,
  derivedPooledMerchant,
  isPositiveUint256,
  isValidEndpointId,
  merchantEndpointMessage,
  parsePooledDeployment,
  PooledAcceptance,
  type EndpointPricingPolicy,
  type MerchantEndpoint,
  type PooledDeployment,
  type SignedMerchantEndpoint,
} from './acceptance.js';
import { setPolicyTypedData, type MandateSourceRule } from './index.js';
import raw003 from './pooled-testnet-003.json' with { type: 'json' };

const accountA = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const accountB = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);

const vaultA1: Address = '0x1111111111111111111111111111111111111111';
const vaultA2: Address = '0x2222222222222222222222222222222222222222';
const vaultB1: Address = '0x3333333333333333333333333333333333333333';

function makeManifest(release: string): PooledDeployment {
  return {
    ...(raw003 as PooledDeployment),
    release: release as PooledDeployment['release'],
  };
}

async function signEndpoint(
  account: typeof accountA,
  deploymentId: Hex,
  merchantId: Hex,
  revision: string,
  acceptedChainIds: number[],
): Promise<SignedMerchantEndpoint> {
  const document: MerchantEndpoint = {
    deploymentId,
    merchantId,
    endpointId: 'report',
    owner: account.address,
    revision,
    issuedAt: '0',
    expiresAt: '99999999999',
    acceptedChainIds,
  };
  const signature = await account.signMessage({
    message: merchantEndpointMessage(document),
  });
  return { document, signature };
}

function createMockClient(
  deployment: PooledDeployment,
  routeIndex: number,
  options: {
    vaults: Map<string, { vault: Address; owner: Address }>;
    blockNumber?: bigint;
    failNextBlock?: boolean;
  },
) {
  const route = deployment.routes[routeIndex]!;
  const counts = {
    getChainId: 0,
    getBlock: 0,
    readContract: new Map<string, number>(),
  };
  const recordCall = (fn: string) => {
    counts.readContract.set(fn, (counts.readContract.get(fn) ?? 0) + 1);
  };
  const client = {
    getChainId: vi.fn(async () => {
      counts.getChainId++;
      return route.chainId;
    }),
    getBlock: vi.fn(async () => {
      counts.getBlock++;
      if (options.failNextBlock) {
        options.failNextBlock = false;
        throw new Error('Transient RPC failure');
      }
      const num = options.blockNumber ?? 100n;
      return {
        number: num,
        hash: ('0x' + num.toString(16).padStart(64, '0')) as Hex,
        timestamp: 1_700_000_000n + num,
      };
    }),
    readContract: vi.fn(
      async ({
        address,
        functionName,
        args,
      }: {
        address: Address;
        functionName: string;
        args?: readonly unknown[];
      }) => {
        recordCall(functionName);
        if (address.toLowerCase() === route.router.toLowerCase()) {
          switch (functionName) {
            case 'deploymentId':
              return deployment.deploymentId;
            case 'token':
              return route.token;
            case 'coordinator':
              return deployment.coordinator.address;
            case 'coordinatorChainId':
              return BigInt(deployment.coordinator.chainId);
            case 'merchantVault': {
              const id = String(args?.[0] ?? '').toLowerCase();
              return options.vaults.get(id)?.vault ?? zeroAddress;
            }
            case 'canonicalMerchant': {
              const vault = String(args?.[0] ?? '').toLowerCase();
              for (const [id, entry] of options.vaults.entries()) {
                if (entry.vault.toLowerCase() === vault) return id;
              }
              return zeroAddress;
            }
          }
        }
        if (address.toLowerCase() === route.token.toLowerCase()) {
          switch (functionName) {
            case 'name':
              return 'USDC';
            case 'decimals':
              return 6;
            case 'DOMAIN_SEPARATOR':
              return domainSeparator({
                domain: {
                  name: 'USDC',
                  version: '2',
                  chainId: route.chainId,
                  verifyingContract: route.token,
                },
              });
          }
        }
        for (const entry of options.vaults.values()) {
          if (entry.vault.toLowerCase() === address.toLowerCase()) {
            switch (functionName) {
              case 'owner':
                return entry.owner;
              case 'token':
                return route.token;
              case 'router':
                return route.router;
            }
          }
        }
        throw new Error(`Unexpected readContract ${address}.${functionName}`);
      },
    ),
  };
  return { client: client as unknown as PublicClient, counts };
}

describe('parsePooledDeployment', () => {
  it('allows pooled-testnet-004 and rejects unsupported releases', () => {
    const parsed = parsePooledDeployment(
      JSON.stringify(makeManifest('pooled-testnet-004')),
    );
    expect(parsed.release).toBe('pooled-testnet-004');
    expect(() =>
      parsePooledDeployment(JSON.stringify(makeManifest('pooled-testnet-005'))),
    ).toThrow('Invalid pooled deployment manifest');
  });
});

describe('PooledAcceptance caching', () => {
  it('caches immutable metadata and positive ready results with 10s TTL and invalidates on configuration', async () => {
    const deployment = parsePooledDeployment(
      JSON.stringify(makeManifest('pooled-testnet-004')),
    );
    const merchantA = derivedPooledMerchant(
      deployment.deploymentId,
      accountA.address,
    );
    const merchantB = derivedPooledMerchant(
      deployment.deploymentId,
      accountB.address,
    );

    const baseVaults = new Map([
      [
        merchantA.merchantId.toLowerCase(),
        { vault: vaultA1, owner: accountA.address },
      ],
      [
        merchantB.merchantId.toLowerCase(),
        { vault: vaultB1, owner: accountB.address },
      ],
    ]);
    const uniVaults = new Map([
      [
        merchantA.merchantId.toLowerCase(),
        { vault: vaultA2, owner: accountA.address },
      ],
    ]);

    const baseMock = createMockClient(deployment, 0, {
      vaults: baseVaults,
      blockNumber: 100n,
    });
    const uniMock = createMockClient(deployment, 1, {
      vaults: uniVaults,
      blockNumber: 200n,
    });
    const clients = new Map<number, PublicClient>([
      [deployment.routes[0]!.chainId, baseMock.client],
      [deployment.routes[1]!.chainId, uniMock.client],
    ]);

    const endpoints = new Map<Hex, SignedMerchantEndpoint>();
    const epA1 = await signEndpoint(
      accountA,
      deployment.deploymentId,
      merchantA.merchantId,
      '1',
      [84532, 1301],
    );
    const epB1 = await signEndpoint(
      accountB,
      deployment.deploymentId,
      merchantB.merchantId,
      '1',
      [84532],
    );
    endpoints.set(merchantA.merchantId, epA1);
    endpoints.set(merchantB.merchantId, epB1);

    let clockMs = 1_000_000;
    const acceptance = new PooledAcceptance(
      deployment,
      clients,
      async (id) => endpoints.get(id)!,
      () => {},
      () => clockMs,
    );

    // 1. Cold read for merchantA: populates immutable chain/vault caches and 10s ready cache.
    const first = await acceptance.read(merchantA.merchantId);
    expect(first.accepts).toHaveLength(2);
    expect(first.readiness[0]?.observation?.blockNumber).toBe('100');
    expect(baseMock.counts.getChainId).toBe(1);
    expect(baseMock.counts.getBlock).toBe(1);
    expect(baseMock.counts.readContract.get('deploymentId')).toBe(1);
    expect(baseMock.counts.readContract.get('DOMAIN_SEPARATOR')).toBe(1);
    expect(baseMock.counts.readContract.get('merchantVault')).toBe(1);
    expect(baseMock.counts.readContract.get('canonicalMerchant')).toBe(1);
    expect(baseMock.counts.readContract.get('owner')).toBe(1);

    // 2. Warm read within 10s: 0 additional RPC calls on both chains.
    clockMs += 9_999;
    const second = await acceptance.read(merchantA.merchantId);
    expect(second.accepts).toHaveLength(2);
    expect(baseMock.counts.getBlock).toBe(1);
    expect(uniMock.counts.getBlock).toBe(1);

    // 3. After 10s TTL expires: only getBlock is called to refresh observation; immutable reads remain cached.
    clockMs += 1;
    const third = await acceptance.read(merchantA.merchantId);
    expect(third.accepts).toHaveLength(2);
    expect(baseMock.counts.getChainId).toBe(1);
    expect(baseMock.counts.getBlock).toBe(2);
    expect(uniMock.counts.getBlock).toBe(2);
    expect(baseMock.counts.readContract.get('deploymentId')).toBe(1);
    expect(baseMock.counts.readContract.get('merchantVault')).toBe(1);
    expect(baseMock.counts.readContract.get('owner')).toBe(1);

    // 4. Cold read for merchantB on the same chain skips chain/router/token metadata reads.
    const bFirst = await acceptance.read(merchantB.merchantId);
    expect(bFirst.accepts).toHaveLength(1);
    expect(baseMock.counts.getChainId).toBe(1);
    expect(baseMock.counts.readContract.get('deploymentId')).toBe(1);
    expect(baseMock.counts.readContract.get('DOMAIN_SEPARATOR')).toBe(1);
    expect(baseMock.counts.readContract.get('merchantVault')).toBe(2);
    expect(baseMock.counts.readContract.get('owner')).toBe(2);

    // 5. configuration(merchantA, newRecord) invalidates merchantA's ready cache without affecting merchantB.
    const epA2 = await signEndpoint(
      accountA,
      deployment.deploymentId,
      merchantA.merchantId,
      '2',
      [84532, 1301],
    );
    await acceptance.configuration(merchantA.merchantId, epA2);
    // configuration(!known && record) already ran ready() once; verify it incremented getBlock.
    expect(baseMock.counts.getBlock).toBe(4); // 1 (A1) + 1 (A3) + 1 (B1) + 1 (config A)
    expect(uniMock.counts.getBlock).toBe(4); // 1 (A1) + 1 (A3) + 1 (B1 null not cached) + 1 (config A)

    // Wait: check merchantB was NOT invalidated by configuration(merchantA, epA2)
    const bCallsBefore = baseMock.counts.getBlock;
    await acceptance.read(merchantB.merchantId);
    expect(baseMock.counts.getBlock).toBe(bCallsBefore);
  });

  it('never caches null results or transient RPC errors', async () => {
    const deployment = parsePooledDeployment(
      JSON.stringify(makeManifest('pooled-testnet-004')),
    );
    const merchantA = derivedPooledMerchant(
      deployment.deploymentId,
      accountA.address,
    );

    const baseVaults = new Map<string, { vault: Address; owner: Address }>();
    const uniVaults = new Map<string, { vault: Address; owner: Address }>();
    const baseMock = createMockClient(deployment, 0, {
      vaults: baseVaults,
      failNextBlock: true,
    });
    const uniMock = createMockClient(deployment, 1, { vaults: uniVaults });
    const clients = new Map<number, PublicClient>([
      [deployment.routes[0]!.chainId, baseMock.client],
      [deployment.routes[1]!.chainId, uniMock.client],
    ]);

    const epA = await signEndpoint(
      accountA,
      deployment.deploymentId,
      merchantA.merchantId,
      '1',
      [84532],
    );

    const clockMs = 1_000_000;
    const acceptance = new PooledAcceptance(
      deployment,
      clients,
      async () => epA,
      () => {},
      () => clockMs,
    );

    // First read: base fails with transient RPC error, uni has no vault -> empty accepts.
    const failed = await acceptance.read(merchantA.merchantId);
    expect(failed.accepts).toHaveLength(0);
    expect(failed.readiness[0]?.observation).toBeNull();
    expect(failed.readiness[1]?.observation).toBeNull();

    // Second read immediately (same timestamp): base now succeeds in finding missing vault (null), still 0 accepts.
    const noVault = await acceptance.read(merchantA.merchantId);
    expect(noVault.accepts).toHaveLength(0);
    expect(baseMock.counts.getBlock).toBe(2);

    // Deploy vault on base and read immediately (same timestamp): must NOT have cached null!
    baseVaults.set(merchantA.merchantId.toLowerCase(), {
      vault: vaultA1,
      owner: accountA.address,
    });
    const ready = await acceptance.read(merchantA.merchantId);
    expect(ready.accepts).toHaveLength(1);
    expect(ready.accepts[0]?.payTo).toBe(vaultA1);
    expect(baseMock.counts.getBlock).toBe(3);
  });
});

async function signCustomEndpoint(
  account: typeof accountA,
  document: MerchantEndpoint,
): Promise<SignedMerchantEndpoint> {
  const signature = await account.signMessage({
    message: merchantEndpointMessage(document),
  });
  return { document, signature };
}

describe('Endpoint IDs, pricing policies, and setPolicyTypedData', () => {
  const deployment = parsePooledDeployment(
    JSON.stringify(makeManifest('pooled-testnet-004')),
  );
  const merchantA = derivedPooledMerchant(
    deployment.deploymentId,
    accountA.address,
  );
  const baseEndpoint: MerchantEndpoint = {
    deploymentId: deployment.deploymentId,
    merchantId: merchantA.merchantId,
    endpointId: 'report',
    owner: accountA.address,
    revision: '1',
    issuedAt: '0',
    expiresAt: '99999999999',
    acceptedChainIds: [84532],
  };

  it('produces byte-for-byte identical merchantEndpointMessage when pricing is omitted', () => {
    const legacyWithTreasury: MerchantEndpoint = {
      ...baseEndpoint,
      treasury: {
        policyRevision: '2',
        destinationsInPreferenceOrder: [1301],
        allowRetainLocally: false,
      },
    };
    expect(merchantEndpointMessage(baseEndpoint)).toBe(
      JSON.stringify([
        'Reactive402 Merchant Endpoint v2',
        baseEndpoint.deploymentId.toLowerCase(),
        baseEndpoint.merchantId.toLowerCase(),
        'report',
        '1',
        '0',
        '99999999999',
        [84532],
        accountA.address.toLowerCase(),
        null,
      ]),
    );
    expect(merchantEndpointMessage(legacyWithTreasury)).toBe(
      JSON.stringify([
        'Reactive402 Merchant Endpoint v2',
        legacyWithTreasury.deploymentId.toLowerCase(),
        legacyWithTreasury.merchantId.toLowerCase(),
        'report',
        '1',
        '0',
        '99999999999',
        [84532],
        accountA.address.toLowerCase(),
        ['2', [1301], false],
      ]),
    );
  });

  it('validates endpointId and positive uint256 helpers', () => {
    expect(isValidEndpointId('report')).toBe(true);
    expect(isValidEndpointId('signal')).toBe(true);
    expect(isValidEndpointId('tier:pro')).toBe(true);
    expect(isValidEndpointId('onboard-v1')).toBe(true);
    expect(isValidEndpointId('api/v1.0_alpha')).toBe(true);
    expect(isValidEndpointId('a'.repeat(64))).toBe(true);

    expect(isValidEndpointId('')).toBe(false);
    expect(isValidEndpointId('../x')).toBe(false);
    expect(isValidEndpointId('a..b')).toBe(false);
    expect(isValidEndpointId('Report')).toBe(false);
    expect(isValidEndpointId('has space')).toBe(false);
    expect(isValidEndpointId('.hidden')).toBe(false);
    expect(isValidEndpointId('a'.repeat(65))).toBe(false);

    expect(isPositiveUint256('1')).toBe(true);
    expect(isPositiveUint256('100000')).toBe(true);
    expect(isPositiveUint256((2n ** 256n - 1n).toString())).toBe(true);
    expect(isPositiveUint256('0')).toBe(false);
    expect(isPositiveUint256('01')).toBe(false);
    expect(isPositiveUint256('-1')).toBe(false);
    expect(isPositiveUint256('')).toBe(false);
    expect(isPositiveUint256((2n ** 256n).toString())).toBe(false);
  });

  it('accepts valid custom endpointIds and rejects invalid ones in authorizeMerchantEndpoint', async () => {
    for (const endpointId of ['signal', 'tier:pro', 'onboard-v1']) {
      const signed = await signCustomEndpoint(accountA, {
        ...baseEndpoint,
        endpointId,
      });
      const authorized = await authorizeMerchantEndpoint(
        deployment,
        merchantA,
        signed,
        10n,
      );
      expect(authorized.endpointId).toBe(endpointId);
    }

    for (const badId of ['../x', '', 'Upper', 'bad id']) {
      const signed = await signCustomEndpoint(accountA, {
        ...baseEndpoint,
        endpointId: badId,
      });
      await expect(
        authorizeMerchantEndpoint(deployment, merchantA, signed, 10n),
      ).rejects.toThrow('Merchant endpoint document failed authorization');
    }
  });

  it('validates EndpointPricingPolicy bounds, dynamic flag, and allowedEndpoints', async () => {
    const validPolicies: EndpointPricingPolicy[] = [
      { defaultAmount: '25000' },
      { allowDynamicPricing: false, defaultAmount: '50000' },
      {
        allowDynamicPricing: true,
        defaultAmount: '10000',
        minAmount: '1000',
        maxAmount: '500000',
        allowedEndpoints: ['signal', 'tier:pro', 'onboard-v1'],
      },
      {
        allowDynamicPricing: true,
        minAmount: '100',
        maxAmount: '100',
        defaultAmount: '100',
      },
    ];
    for (const pricing of validPolicies) {
      const signed = await signCustomEndpoint(accountA, {
        ...baseEndpoint,
        pricing,
      });
      const authorized = await authorizeMerchantEndpoint(
        deployment,
        merchantA,
        signed,
        10n,
      );
      expect(authorized.pricing).toEqual(pricing);
    }

    const invalidPolicies: EndpointPricingPolicy[] = [
      { defaultAmount: '0' },
      { allowDynamicPricing: false, minAmount: '100' },
      { allowDynamicPricing: false, maxAmount: '1000' },
      { allowDynamicPricing: false, allowedEndpoints: ['signal'] },
      { minAmount: '100' },
      { allowDynamicPricing: true, minAmount: '500', maxAmount: '100' },
      {
        allowDynamicPricing: true,
        minAmount: '1000',
        defaultAmount: '500',
      },
      {
        allowDynamicPricing: true,
        maxAmount: '1000',
        defaultAmount: '1500',
      },
      {
        allowDynamicPricing: true,
        allowedEndpoints: ['signal', 'signal'],
      },
      {
        allowDynamicPricing: true,
        allowedEndpoints: ['../x'],
      },
      {
        allowDynamicPricing: true,
        allowedEndpoints: Array.from({ length: 65 }, (_, i) => `ep-${i}`),
      },
    ];
    for (const pricing of invalidPolicies) {
      const signed = await signCustomEndpoint(accountA, {
        ...baseEndpoint,
        pricing,
      });
      await expect(
        authorizeMerchantEndpoint(deployment, merchantA, signed, 10n),
      ).rejects.toThrow('Merchant endpoint document failed authorization');
    }
  });

  it('PooledAcceptance.read uses pricing.defaultAmount and returns merchantId, endpointId, and pricing', async () => {
    const baseVaults = new Map([
      [
        merchantA.merchantId.toLowerCase(),
        { vault: vaultA1, owner: accountA.address },
      ],
    ]);
    const uniVaults = new Map<string, { vault: Address; owner: Address }>();
    const baseMock = createMockClient(deployment, 0, { vaults: baseVaults });
    const uniMock = createMockClient(deployment, 1, { vaults: uniVaults });
    const clients = new Map<number, PublicClient>([
      [deployment.routes[0]!.chainId, baseMock.client],
      [deployment.routes[1]!.chainId, uniMock.client],
    ]);

    const pricing: EndpointPricingPolicy = {
      defaultAmount: '250000',
      allowDynamicPricing: true,
      minAmount: '1000',
      maxAmount: '5000000',
      allowedEndpoints: ['signal', 'tier:pro'],
    };
    const signed = await signCustomEndpoint(accountA, {
      ...baseEndpoint,
      endpointId: 'tier:pro',
      pricing,
    });
    const acceptance = new PooledAcceptance(
      deployment,
      clients,
      async () => signed,
      () => {},
    );
    const result = await acceptance.read(merchantA.merchantId);
    expect(result.merchantId).toBe(merchantA.merchantId);
    expect(result.endpointId).toBe('tier:pro');
    expect(result.pricing).toEqual(pricing);
    expect(result.accepts).toHaveLength(1);
    expect(result.accepts[0]?.amount).toBe('250000');
    expect(result.accepts[0]?.extra.endpointId).toBe('tier:pro');
  });

  it('setPolicyTypedData builds EIP-712 typed data matching TreasuryMandates.sol', () => {
    const rule: MandateSourceRule = {
      poolId: deployment.pool.poolId,
      sourceChainId: 84532n,
      sourceVault: vaultA1,
      destinationChainId: 1301n,
      destinationRecipient: accountA.address,
      operatorRecipient: deployment.operator,
      accumulationThreshold: 100_000n,
      operatingFloor: 0n,
      grossLot: 100_000n,
      minimumNet: 98_000n,
      maximumFee: 2_000n,
      expiresAt: 1_900_000_000n,
    };
    const typedData = setPolicyTypedData({
      chainId: deployment.coordinator.chainId,
      verifyingContract: deployment.coordinator.mandates,
      deploymentId: deployment.deploymentId,
      merchant: merchantA.merchantId,
      expectedRevision: 0n,
      rules: [rule],
      deadline: 1_800_000_000n,
    });

    expect(typedData.domain).toEqual({
      name: 'Reactive402 Treasury Mandates',
      version: '2',
      chainId: BigInt(deployment.coordinator.chainId),
      verifyingContract: deployment.coordinator.mandates,
    });
    expect(typedData.primaryType).toBe('SetPolicy');

    const digest = hashTypedData(typedData);

    // Cross-check manually against TreasuryMandates.sol typehashes and encoding.
    const sourceRuleTypehash = keccak256(
      stringToHex(
        'SourceRule(bytes32 poolId,uint256 sourceChainId,address sourceVault,uint256 destinationChainId,address destinationRecipient,address operatorRecipient,uint256 accumulationThreshold,uint256 operatingFloor,uint256 grossLot,uint256 minimumNet,uint256 maximumFee,uint256 expiresAt)',
      ),
    );
    const setPolicyTypehash = keccak256(
      stringToHex(
        'SetPolicy(bytes32 deploymentId,bytes32 merchant,uint256 expectedRevision,SourceRule[] rules,uint256 deadline)SourceRule(bytes32 poolId,uint256 sourceChainId,address sourceVault,uint256 destinationChainId,address destinationRecipient,address operatorRecipient,uint256 accumulationThreshold,uint256 operatingFloor,uint256 grossLot,uint256 minimumNet,uint256 maximumFee,uint256 expiresAt)',
      ),
    );
    const ruleHash = keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'bytes32' },
          { type: 'uint256' },
          { type: 'address' },
          { type: 'uint256' },
          { type: 'address' },
          { type: 'address' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
        ],
        [
          sourceRuleTypehash,
          rule.poolId,
          rule.sourceChainId,
          rule.sourceVault,
          rule.destinationChainId,
          rule.destinationRecipient,
          rule.operatorRecipient,
          rule.accumulationThreshold,
          rule.operatingFloor,
          rule.grossLot,
          rule.minimumNet,
          rule.maximumFee,
          rule.expiresAt,
        ],
      ),
    );
    const structHash = keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'bytes32' },
          { type: 'bytes32' },
          { type: 'uint256' },
          { type: 'bytes32' },
          { type: 'uint256' },
        ],
        [
          setPolicyTypehash,
          deployment.deploymentId,
          merchantA.merchantId,
          0n,
          keccak256(encodePacked(['bytes32[]'], [[ruleHash]])),
          1_800_000_000n,
        ],
      ),
    );
    const solDomainSeparator = domainSeparator({
      domain: {
        name: 'Reactive402 Treasury Mandates',
        version: '2',
        chainId: BigInt(deployment.coordinator.chainId),
        verifyingContract: deployment.coordinator.mandates,
      },
    });
    const manualDigest = keccak256(
      encodePacked(
        ['string', 'bytes32', 'bytes32'],
        ['\x19\x01', solDomainSeparator, structHash],
      ),
    );
    expect(digest).toBe(manualDigest);
  });
});
