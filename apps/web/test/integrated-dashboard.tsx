import { createRoot } from 'react-dom/client';
import { createPublicClient, defineChain, http } from 'viem';
import {
  createViemTreasuryAdapter,
  type Address,
  type StaticChainMetadata,
  type TreasuryAdapter,
} from '@reactive402/shared';
import { Dashboard } from '../src/App.js';
import { InjectedDashboard } from '../src/InjectedDashboard.js';
import '../src/styles.css';

type Deployment = {
  coordinator: { chainId: number; address: Address; startBlock: string };
  chains: (Omit<StaticChainMetadata, 'startBlock'> & { startBlock: string })[];
};

const root = createRoot(document.getElementById('root')!);

async function mount() {
  try {
    const response = await fetch('/__integration/deployment');
    if (!response.ok)
      throw new Error(`Deployment request failed (${response.status})`);
    const { coordinator, chains } = (await response.json()) as Deployment;
    const networks = new Map(
      [coordinator, ...chains].map(({ chainId }) => {
        const network = defineChain({
          id: chainId,
          name: `Local chain ${chainId}`,
          nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
          rpcUrls: {
            default: {
              http: [
                new URL(`/__integration/rpc/${chainId}`, location.origin).href,
              ],
            },
          },
        });
        return [chainId, network];
      }),
    );
    const options = {
      coordinator: {
        ...coordinator,
        startBlock: BigInt(coordinator.startBlock),
      },
      chains: chains.map((chain) => ({
        ...chain,
        startBlock: BigInt(chain.startBlock),
      })),
      clients: new Map(
        [...networks].map(([id, chain]) => [
          id,
          createPublicClient({
            chain,
            transport: http(undefined, { retryCount: 0 }),
          }),
        ]),
      ),
    };
    if (new URLSearchParams(location.search).has('onboarding')) {
      root.render(
        <InjectedDashboard
          environmentLabel="Local Hardhat onboarding"
          networks={networks}
          createAdapter={(wallet, walletAccount): TreasuryAdapter =>
            createViemTreasuryAdapter({ ...options, wallet, walletAccount })
          }
        />,
      );
      return;
    }
    const adapter = createViemTreasuryAdapter({
      ...options,
      wallet: () =>
        Promise.reject(
          new Error('The local dashboard integration is read-only'),
        ),
    });
    root.render(
      <Dashboard
        environmentLabel="Local Hardhat integration"
        adapter={adapter}
        account={undefined}
        connect={() => {}}
        walletLabel="No local wallet configured"
      />,
    );
  } catch (error) {
    root.render(<main role="alert">{String(error)}</main>);
  }
}

void mount();
