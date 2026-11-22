import {
  decodePaymentResponseHeader,
  wrapFetchWithPayment,
  x402Client,
} from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { paymentOptions, PURCHASE_AMOUNT } from '@reactive402/shared';
import { loadTestnetTreasury } from '@reactive402/shared/testnet-server';
import { privateKeyToAccount } from 'viem/accounts';
import { isHash, type Address, type Hex } from 'viem';

interface ExpectedPayment {
  asset: Address;
  payTo: Address;
  maximum: bigint;
  exact?: boolean;
  domain?: { name: string; version: string };
}

export async function buyReport(
  url: string,
  chainId: number,
  key: Hex,
  expectedPayment?: ExpectedPayment,
) {
  const network = `eip155:${chainId}` as const;
  const client = new x402Client().register(
    network,
    new ExactEvmScheme(privateKeyToAccount(key)),
  );
  if (expectedPayment) {
    const { asset, payTo, maximum, exact, domain } = expectedPayment;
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
          requirement.payTo.toLowerCase() === payTo.toLowerCase() &&
          (!exact || requirement.amount === maximum.toString()) &&
          (!domain ||
            (requirement.extra?.name === domain.name &&
              requirement.extra?.version === domain.version)),
      ),
    );
  }
  return wrapFetchWithPayment(fetch, client)(url);
}
if (process.argv[1]?.endsWith('/buyer.ts')) {
  const url = process.env.RESOURCE_URL ?? 'http://127.0.0.1:3001/report';
  const chainId = Number(process.env.PAYMENT_CHAIN_ID ?? 31337);
  if (
    (process.env.TESTNET_RELEASE ||
      !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) &&
    process.env.ALLOW_TESTNET_PURCHASE !== 'yes'
  )
    throw new Error(
      'Testnet or remote purchase requires ALLOW_TESTNET_PURCHASE=yes',
    );
  const key = process.env.BUYER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error('Supply disposable BUYER_PRIVATE_KEY locally');
  const testnet = await loadTestnetTreasury();
  let expected: ExpectedPayment | undefined;
  if (testnet) {
    const config = await testnet.adapter.readConfiguration();
    const route = paymentOptions(config, Date.now()).find(
      ({ network }) => network === `eip155:${chainId}`,
    );
    if (!route)
      throw new Error('Payment chain must be registered, ready and accepted');
    expected = {
      asset: route.asset,
      payTo: route.payTo,
      maximum: PURCHASE_AMOUNT,
      exact: true,
      domain: route.extra,
    };
  }
  const response = await buyReport(url, chainId, key as Hex, expected);
  console.log(response.status, await response.text());
  if (!response.ok) {
    process.exitCode = 1;
  } else {
    const header = response.headers.get('payment-response');
    if (header) {
      const settlement = decodePaymentResponseHeader(header);
      console.log(JSON.stringify(settlement));
      if (
        !settlement.success ||
        !isHash(settlement.transaction) ||
        settlement.network !== `eip155:${chainId}`
      )
        process.exitCode = 1;
    } else if (testnet) {
      throw new Error('Paid response missing settlement receipt');
    }
  }
}
