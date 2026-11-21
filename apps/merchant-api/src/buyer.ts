import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
export async function buyReport(
  url: string,
  chainId: number,
  key: Hex,
  expectedPayment?: { asset: Address; payTo: Address; maximum: bigint },
) {
  const network = `eip155:${chainId}` as const;
  const client = new x402Client().register(
    network,
    new ExactEvmScheme(privateKeyToAccount(key)),
  );
  if (expectedPayment) {
    const { asset, payTo, maximum } = expectedPayment;
    client.setSpendControls({
      allowedAssets: [
        { network, asset, maxAmountPerPayment: maximum.toString() },
      ],
    });
    client.registerPolicy((_version, requirements) =>
      requirements.filter(
        (requirement) =>
          requirement.network === network &&
          requirement.asset.toLowerCase() === asset.toLowerCase() &&
          requirement.payTo.toLowerCase() === payTo.toLowerCase(),
      ),
    );
  }
  return wrapFetchWithPayment(fetch, client)(url);
}
if (process.argv[1]?.endsWith('/buyer.ts')) {
  const url = process.env.RESOURCE_URL ?? 'http://127.0.0.1:3001/report';
  const chainId = Number(process.env.PAYMENT_CHAIN_ID ?? 31337);
  if (
    !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) &&
    process.env.ALLOW_TESTNET_PURCHASE !== 'yes'
  )
    throw new Error(
      'Remote purchase requires explicit ALLOW_TESTNET_PURCHASE=yes in the later local live session',
    );
  const key = process.env.BUYER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error('Supply disposable BUYER_PRIVATE_KEY locally');
  const response = await buyReport(url, chainId, key as Hex);
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
}
