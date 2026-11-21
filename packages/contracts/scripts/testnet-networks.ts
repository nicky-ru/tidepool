export const testnetNetworks = {
  lasna: { chainId: 5318007, rpcEnv: 'REACTIVE_RPC' },
  baseSepolia: { chainId: 84532, rpcEnv: 'BASE_SEPOLIA_RPC' },
  ethereumSepolia: { chainId: 11155111, rpcEnv: 'ETHEREUM_SEPOLIA_RPC' },
  unichainSepolia: { chainId: 1301, rpcEnv: 'UNICHAIN_RPC' },
} as const;

export function testnetRpc(variable: string): string {
  const url = process.env[variable];
  if (!url || URL.parse(url)?.protocol !== 'https:')
    throw new Error(`Export an HTTPS RPC URL as ${variable}`);
  return url;
}
