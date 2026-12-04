import {
  getAddress,
  isAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type createPublicClient,
} from 'viem';
import type { PooledArgs } from '../ignition/modules/PooledOperator.js';

const paymentChains = ['baseSepolia', 'unichainSepolia'] as const;
export type PaymentChain = (typeof paymentChains)[number];
export type PooledNetwork = 'lasna' | PaymentChain;
export type PooledClient = ReturnType<typeof createPublicClient>;

export const creationSteps = {
  coordinator: { network: 'lasna', contract: 'PooledCoordinator' },
  'share-register': { network: 'lasna', contract: 'PoolShareRegister' },
  automator: { network: 'lasna', contract: 'SweepAutomator' },
  'base-router': { network: 'baseSepolia', contract: 'PooledRouter' },
  'unichain-router': { network: 'unichainSepolia', contract: 'PooledRouter' },
  'base-pool-vault': { network: 'baseSepolia', contract: 'PoolVault' },
  'unichain-pool-vault': { network: 'unichainSepolia', contract: 'PoolVault' },
  'base-corrective-vault': { network: 'baseSepolia', contract: 'Vault' },
  'unichain-corrective-vault': {
    network: 'unichainSepolia',
    contract: 'Vault',
  },
  'base-merchant-vault': { network: 'baseSepolia', contract: 'Vault' },
  'unichain-merchant-vault': { network: 'unichainSepolia', contract: 'Vault' },
} as const;
export type CreationStep = keyof typeof creationSteps;

export const adoptedSteps = [
  'coordinator',
  'share-register',
  'base-router',
  'unichain-router',
  'base-pool-vault',
  'unichain-pool-vault',
] as const;

export function pooledAddress(
  value: string | undefined,
  label: string,
): Address {
  if (!value || !isAddress(value) || value.toLowerCase() === zeroAddress)
    throw new Error(`Invalid ${label} address`);
  return getAddress(value);
}

type CreationContext = {
  operator: Address;
  deploymentId: Hex;
  poolId: Hex;
  chainId(network: PooledNetwork): number;
  client(network: PooledNetwork): Promise<PooledClient>;
  confirmed(step: CreationStep): Promise<Address>;
  route(network: PaymentChain): { token: Address; callbackProxy: Address };
  correctiveOwner(): Address;
};

export async function planCreation(
  step: CreationStep,
  context: CreationContext,
): Promise<PooledArgs> {
  const { operator, deploymentId, poolId } = context;
  if (step === 'coordinator') return [deploymentId, operator];
  const coordinator = await context.confirmed('coordinator');
  if (step === 'share-register')
    return [
      coordinator,
      poolId,
      paymentChains.map((chain) => BigInt(context.chainId(chain))),
    ];
  if (step === 'automator') return [coordinator, poolId];

  const { network, contract } = creationSteps[step];
  const { token, callbackProxy } = context.route(network);
  const client = await context.client(network);
  const [code, decimals] = await Promise.all([
    client.getCode({ address: callbackProxy }),
    client.readContract({
      address: token,
      abi: parseAbi(['function decimals() view returns (uint8)']),
      functionName: 'decimals',
    }),
  ]);
  if (!code || code === '0x' || decimals !== 6)
    throw new Error(`${network}: expected an Omni proxy and six-decimal USDC`);
  if (contract === 'PooledRouter')
    return [
      deploymentId,
      BigInt(context.chainId('lasna')),
      coordinator,
      token,
      callbackProxy,
      operator,
    ];

  const router = await context.confirmed(
    network === 'baseSepolia' ? 'base-router' : 'unichain-router',
  );
  if (contract === 'PoolVault') return [router, poolId];
  const corrective = step.endsWith('corrective-vault');
  const owner = corrective
    ? context.correctiveOwner()
    : pooledAddress(process.env.MERCHANT, 'Merchant');
  if (!corrective && owner === operator)
    throw new Error('Merchant and Operator must be distinct');
  return [owner, router, token];
}

const creationIdentity = parseAbi([
  'function deploymentId() view returns (bytes32)',
  'function operator() view returns (address)',
  'function mandates() view returns (address)',
  'function coordinator() view returns (address)',
  'function coordinatorChainId() view returns (uint256)',
  'function poolId() view returns (bytes32)',
  'function chainIds(uint256) view returns (uint256)',
  'function router() view returns (address)',
  'function token() view returns (address)',
  'function _SERVICE_PROVIDER() view returns (address)',
  'function owner() view returns (address)',
]);

export async function verifyCreationIdentity(
  client: PooledClient,
  contract: string,
  address: Address,
  args: PooledArgs,
) {
  const identity = { address, abi: creationIdentity } as const;
  type Field = Exclude<(typeof creationIdentity)[number]['name'], 'chainIds'>;
  async function check(field: Field, expected: PooledArgs[number]) {
    const observed = await client.readContract({
      ...identity,
      functionName: field,
    });
    if (String(observed).toLowerCase() !== String(expected).toLowerCase())
      throw new Error(`${contract} ${address} has unexpected ${field}`);
  }
  switch (contract) {
    case 'PooledCoordinator': {
      await Promise.all([
        check('deploymentId', args[0]!),
        check('operator', args[1]!),
      ]);
      const mandates = await client.readContract({
        ...identity,
        functionName: 'mandates',
      });
      const parent = await client.readContract({
        ...identity,
        address: mandates,
        functionName: 'coordinator',
      });
      if (getAddress(parent) !== address)
        throw new Error('Mandates coordinator mismatch');
      break;
    }
    case 'PoolShareRegister': {
      await Promise.all([
        check('coordinator', args[0]!),
        check('poolId', args[1]!),
      ]);
      const chains = await Promise.all(
        [0n, 1n].map((index) =>
          client.readContract({
            ...identity,
            functionName: 'chainIds',
            args: [index],
          }),
        ),
      );
      if (String(chains) !== String(args[2]))
        throw new Error('Share register chain order mismatch');
      break;
    }
    case 'SweepAutomator':
      await Promise.all([
        check('coordinator', args[0]!),
        check('poolId', args[1]!),
      ]);
      break;
    case 'PooledRouter':
      await Promise.all(
        (
          [
            'deploymentId',
            'coordinatorChainId',
            'coordinator',
            'token',
            '_SERVICE_PROVIDER',
            'operator',
          ] as const
        ).map((field, index) => check(field, args[index]!)),
      );
      break;
    case 'PoolVault': {
      await Promise.all([check('router', args[0]!), check('poolId', args[1]!)]);
      const token = await client.readContract({
        ...identity,
        address: pooledAddress(String(args[0]), 'router'),
        functionName: 'token',
      });
      await check('token', token);
      break;
    }
    case 'Vault':
      await Promise.all(
        (['owner', 'router', 'token'] as const).map((field, index) =>
          check(field, args[index]!),
        ),
      );
      break;
    default:
      throw new Error(`Unknown pooled contract ${contract}`);
  }
}
