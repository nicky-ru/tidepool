import { configVariable, defineConfig, task } from 'hardhat/config';
import { ArgumentType } from 'hardhat/types/arguments';
import viem from '@nomicfoundation/hardhat-viem';
import nodeTest from '@nomicfoundation/hardhat-node-test-runner';
import ignitionViem from '@nomicfoundation/hardhat-ignition-viem';
import keystore from '@nomicfoundation/hardhat-keystore';
import { testnetNetworks } from './scripts/testnet-networks.js';
import localProfile from '../../docs/v0.2/local-profile.json' with { type: 'json' };

const localRpcPortOffset = Number(
  process.env.POOLED_BROWSER_RPC_PORT_OFFSET ?? 0,
);

const compiler = {
  version: '0.8.29',
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris' },
};

function testnet(chainId: number, rpc: string) {
  return {
    type: 'http' as const,
    chainId,
    url: configVariable(rpc),
    accounts: [configVariable('TESTNET_OPERATOR_PRIVATE_KEY')],
    // Lasna's RPC suggests a zero tip, but its transaction pool requires 1 wei.
    ...(chainId === testnetNetworks.lasna.chainId && {
      ignition: { maxPriorityFeePerGas: 1n },
    }),
  };
}

export default defineConfig({
  plugins: [viem, nodeTest, ignitionViem, keystore],
  tasks: [
    task('setup-testnet', 'Check or prepare testnet wallets and funding')
      .addOption({
        name: 'profile',
        type: ArgumentType.STRING,
        description: 'Testnet funding profile (v0.1 or v0.2)',
        defaultValue: 'v0.2',
      })
      .addOption({
        name: 'funder',
        type: ArgumentType.STRING,
        defaultValue: 'firstDev',
      })
      .addFlag({
        name: 'createWallets',
        description: 'Create missing encrypted Foundry wallets',
      })
      .addFlag({
        name: 'passwordOnly',
        description: 'Use password-only wallet creation',
      })
      .addFlag({
        name: 'broadcast',
        description: 'Send native gas top-ups to role wallets',
      })
      .setAction(() => import('./scripts/testnet-setup.js'))
      .build(),
    task(
      'deploy-testnet',
      'Preflight or deploy a versioned Reactive402 testnet release',
    )
      .addOption({
        name: 'profile',
        type: ArgumentType.STRING,
        description: 'Testnet deployment profile (v0.1 or v0.2)',
        defaultValue: 'v0.2',
      })
      .addOption({
        name: 'release',
        type: ArgumentType.STRING,
        defaultValue: '',
      })
      .addOption({
        name: 'step',
        type: ArgumentType.STRING,
        description: 'Individual v0.2 deployment step',
        defaultValue: 'coordinator',
      })
      .addFlag({
        name: 'broadcast',
        description: 'Send deployment transactions',
      })
      .setAction(() => import('./scripts/testnet-deploy.js'))
      .build(),
  ],
  solidity: { profiles: { default: compiler, production: compiler } },
  networks: {
    hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' },
    ...Object.fromEntries(
      localProfile.networks.map(({ name, chainId }) => [
        name,
        { type: 'edr-simulated' as const, chainId },
      ]),
    ),
    ...Object.fromEntries(
      localProfile.networks.map(({ name, chainId, port }) => [
        name + 'Rpc',
        {
          type: 'http' as const,
          chainId,
          url: 'http://127.0.0.1:' + (port + localRpcPortOffset),
        },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(testnetNetworks).map(([name, { chainId, rpcEnv }]) => [
        name,
        testnet(chainId, rpcEnv),
      ]),
    ),
  },
});
