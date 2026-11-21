import { defineConfig } from 'hardhat/config';
import viem from '@nomicfoundation/hardhat-viem';
import nodeTest from '@nomicfoundation/hardhat-node-test-runner';
export default defineConfig({
  plugins: [viem, nodeTest],
  solidity: {
    version: '0.8.29',
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris' },
  },
  networks: { hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' } },
});
