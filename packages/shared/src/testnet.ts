import {
  createPublicClient,
  domainSeparator,
  getAddress,
  http,
  parseAbi,
  type Chain,
  type PublicClient,
} from 'viem';
import {
  baseSepolia,
  reactiveTestnet,
  sepolia,
  unichainSepolia,
} from 'viem/chains';
import release from '../../contracts/ignition/deployments/testnet-001/contracts.json' with { type: 'json' };
import type { StaticChainMetadata } from './viem-adapter.js';

export const testnetNetworks: ReadonlyMap<number, Chain> = new Map(
  [reactiveTestnet, baseSepolia, sepolia, unichainSepolia].map((chain) => [
    chain.id,
    chain,
  ]),
);

export const testnetDeployment = {
  release: release.release,
  coordinator: {
    chainId: release.coordinatorChainId,
    address: getAddress(release.coordinator),
    startBlock: BigInt(release.coordinatorStartBlock),
    rpcEnv: 'REACTIVE_RPC',
  },
  chains: release.chains.map((route) => {
    const explorer = testnetNetworks.get(route.chainId)?.blockExplorers
      ?.default;
    if (!explorer) throw new Error(`Missing explorer for ${route.name}`);
    return {
      chainId: route.chainId,
      name: route.name,
      network: `eip155:${route.chainId}`,
      token: getAddress(route.token),
      router: getAddress(route.router),
      callbackProxy: getAddress(route.callbackProxy),
      explorer: explorer.url,
      startBlock: BigInt(route.startBlock),
      decimals: 6,
      tokenName: 'USDC',
      tokenVersion: '2',
      rpcEnv: route.rpcEnv,
    } satisfies StaticChainMetadata & { router: `0x${string}`; rpcEnv: string };
  }),
};

export function createTestnetClients(
  rpcUrls?: ReadonlyMap<number, string>,
): ReadonlyMap<number, PublicClient> {
  return new Map(
    [...testnetNetworks].map(([id, chain]) => [
      id,
      createPublicClient({
        chain,
        transport: http(rpcUrls?.get(id), { timeout: 10_000, retryCount: 0 }),
      }),
    ]),
  );
}

const domainAbi = parseAbi([
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);

export async function readTestnetPaymentMetadata(
  clients: ReadonlyMap<number, PublicClient>,
) {
  return Promise.all(
    testnetDeployment.chains.map(async (route) => {
      const client = clients.get(route.chainId);
      if (!client || (await client.getChainId()) !== route.chainId)
        throw new Error(`RPC chain mismatch for ${route.name}`);
      const blockNumber = await client.getBlockNumber();
      const base = {
        address: route.token,
        abi: domainAbi,
        blockNumber,
      } as const;
      const [tokenName, tokenVersion, decimals, separator] = await Promise.all([
        client.readContract({ ...base, functionName: 'name' }),
        client.readContract({ ...base, functionName: 'version' }),
        client.readContract({ ...base, functionName: 'decimals' }),
        client.readContract({ ...base, functionName: 'DOMAIN_SEPARATOR' }),
      ]);
      const domain = {
        name: tokenName,
        version: tokenVersion,
        chainId: route.chainId,
        verifyingContract: route.token,
      };
      if (
        !tokenName ||
        !tokenVersion ||
        decimals !== 6 ||
        domainSeparator({ domain }) !== separator
      )
        throw new Error(
          `Could not verify USDC signing domain on ${route.name}`,
        );
      return { ...route, tokenName, tokenVersion };
    }),
  );
}
