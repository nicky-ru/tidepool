import { createRoot } from 'react-dom/client';
import { createPublicClient, http } from 'viem';
import {
  createViemTreasuryAdapter,
  type Address,
  type StaticChainMetadata,
} from '@reactive402/shared';
import { Dashboard } from '../src/App.js';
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
    const clients = new Map(
      [coordinator, ...chains].map(({ chainId }) => [
        chainId,
        createPublicClient({
          transport: http(
            new URL(`/__integration/rpc/${chainId}`, window.location.origin)
              .href,
            { retryCount: 0 },
          ),
        }),
      ]),
    );
    const adapter = createViemTreasuryAdapter({
      coordinator: {
        ...coordinator,
        startBlock: BigInt(coordinator.startBlock),
      },
      chains: chains.map((chain) => ({
        ...chain,
        startBlock: BigInt(chain.startBlock),
      })),
      clients,
      wallet: async () => {
        throw new Error('The local dashboard integration is read-only');
      },
    });
    root.render(
      <>
        <div className="preview">Local Hardhat integration</div>
        <Dashboard
          adapter={adapter}
          account={undefined}
          connect={() => {}}
          walletLabel="No local wallet configured"
        />
      </>,
    );
  } catch (error) {
    root.render(<main role="alert">{String(error)}</main>);
  }
}

void mount();
