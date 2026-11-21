import { readFile } from 'node:fs/promises';
const path = process.argv[2];
if (!path) {
  console.error(
    'Usage: node scripts/testnet-preflight.mjs <deployment-manifest.json> [--rpc-read]',
  );
  process.exit(1);
}
const manifest = JSON.parse(await readFile(path, 'utf8'));
const expected = [84532, 11155111, 1301];
const errors = [];
if (manifest.coordinatorChainId !== 5318007)
  errors.push('Coordinator must be Lasna 5318007');
if (manifest.merchant?.toLowerCase() === manifest.maker?.toLowerCase())
  errors.push('Merchant and maker must be distinct');
const address = /^0x[0-9a-fA-F]{40}$/;
for (const role of ['merchant', 'maker', 'operator', 'coordinator'])
  if (!address.test(manifest[role] ?? '') || /^0x0+$/.test(manifest[role]))
    errors.push(`Missing/nonzero ${role}`);
for (const chainId of expected) {
  const c = manifest.chains?.find((c) => c.chainId === chainId);
  if (!c) {
    errors.push(`Missing chain ${chainId}`);
    continue;
  }
  for (const key of [
    'token',
    'router',
    'callbackProxy',
    'merchantVault',
    'makerVault',
  ])
    if (!address.test(c[key] ?? '') || /^0x0+$/.test(c[key]))
      errors.push(`${chainId}: missing ${key}`);
  if (
    c.decimals !== 6 ||
    !c.tokenName ||
    !c.tokenVersion ||
    !c.verifiedAt ||
    !c.officialSource
  )
    errors.push(`${chainId}: token/proxy metadata not verified`);
  if (process.argv.includes('--rpc-read')) {
    const url = process.env[c.rpcEnv];
    if (!url) {
      errors.push(`${chainId}: missing RPC environment`);
      continue;
    }
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_chainId',
          params: [],
        }),
        signal: AbortSignal.timeout(10000),
      });
      const result = await response.json();
      if (Number(BigInt(result.result)) !== chainId)
        errors.push(`${chainId}: RPC chain mismatch`);
    } catch {
      errors.push(`${chainId}: RPC unavailable (URL redacted)`);
    }
  }
}
console.log(
  JSON.stringify(
    {
      mode: 'READ-ONLY; no signing or transactions',
      requiredRoles: ['merchant', 'maker/operator', 'buyer', 'facilitator'],
      requiredFunds: [
        'destination ETH for owners, routers and facilitator',
        'Lasna REACT for coordinator',
        'buyer USDC 0.01 per chain',
        'merchant USDC 9.99 threshold seed; 25 for repeated lot',
        'preferred maker USDC >=9.95 per lot',
      ],
      errors,
    },
    null,
    2,
  ),
);
if (errors.length) process.exitCode = 1;
