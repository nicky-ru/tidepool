import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { TreasuryAdapter } from '@reactive402/shared';
import {
  createFacilitatorApp,
  FacilitatorEngine,
  SqliteCoordinationStore,
  makeViemNetworkSigner,
} from './index.js';
const modulePath = process.env.TREASURY_ADAPTER_MODULE;
if (!modulePath)
  throw new Error(
    'TREASURY_ADAPTER_MODULE must export an authenticated TreasuryAdapter as adapter',
  );
const imported = (await import(pathToFileURL(resolve(modulePath)).href)) as {
  adapter: TreasuryAdapter;
};
if (!imported.adapter?.read) throw new Error('Invalid TreasuryAdapter module');
const apiKey = process.env.FACILITATOR_API_KEY ?? '';
const urls = JSON.parse(process.env.RPC_URLS_JSON ?? '{}') as Record<
  string,
  string
>;
const store = new SqliteCoordinationStore(
  process.env.COORDINATION_DB ?? 'facilitator.sqlite',
);
const snapshot = await imported.adapter.read();
const networks = snapshot.config.chains.map((c) => {
  const rpc = urls[c.chainId];
  if (!rpc) throw new Error(`Missing RPC for chain ${c.chainId}`);
  if (
    !['127.0.0.1', 'localhost'].includes(new URL(rpc).hostname) &&
    process.env.ALLOW_TESTNET_SERVICE !== 'yes'
  )
    throw new Error(
      'Public RPC signer requires explicit later local live enablement',
    );
  const key = process.env[`SPONSOR_PRIVATE_KEY_${c.chainId}`];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error(`Missing disposable sponsor for chain ${c.chainId}`);
  const chain = defineChain({
    id: c.chainId,
    name: c.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  return makeViemNetworkSigner(
    c.chainId,
    privateKeyToAccount(key as Hex),
    createPublicClient({
      chain,
      transport: http(rpc, { timeout: 10000, retryCount: 0 }),
    }),
    store,
  );
});
const engine = new FacilitatorEngine(
  store,
  async () => (await imported.adapter.read()).config,
  networks,
);
const server = createFacilitatorApp(engine, apiKey).listen(
  Number(process.env.PORT ?? 3002),
  '127.0.0.1',
  () => console.log('Facilitator listening on loopback'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      store.close();
    });
  });
