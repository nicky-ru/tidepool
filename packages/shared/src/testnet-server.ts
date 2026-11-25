import { createHmac } from 'node:crypto';
import {
  createTestnetClients,
  readTestnetPaymentMetadata,
  testnetDeployment,
} from './testnet.js';
import { createViemTreasuryAdapter } from './viem-adapter.js';

export async function loadTestnetTreasury() {
  const release = process.env.TESTNET_RELEASE;
  if (!release) return undefined;
  if (release !== testnetDeployment.release)
    throw new Error(`Unknown testnet release ${release}`);

  const rpcUrls = new Map(
    [testnetDeployment.coordinator, ...testnetDeployment.chains].map(
      ({ chainId, rpcEnv }) => {
        const rpc = process.env[rpcEnv];
        if (!rpc || URL.parse(rpc)?.protocol !== 'https:')
          throw new Error(`Export an HTTPS URL as ${rpcEnv}`);
        return [chainId, rpc];
      },
    ),
  );
  const clients = createTestnetClients(rpcUrls);
  const chains = await readTestnetPaymentMetadata(clients);
  const adapter = createViemTreasuryAdapter({
    coordinator: testnetDeployment.coordinator,
    chains,
    clients,
    wallet: async () => {
      throw new Error('Payment services use a read-only treasury adapter');
    },
  });
  return { adapter, chains, rpcUrls };
}

export function pooledFacilitatorCredential(
  secret: string,
  deploymentId: string,
  merchantId: string,
) {
  const digest = createHmac('sha256', secret)
    .update(`reactive402:pooled:${deploymentId}:${merchantId}`)
    .digest('hex');
  return `${merchantId}.${digest}`;
}
