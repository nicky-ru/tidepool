import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import {
  PooledAcceptance,
  pooledServiceEnvironment,
} from '@reactive402/shared/pooled';
import {
  decodePaymentResponseHeader,
  wrapFetchWithPayment,
  x402Client,
} from '@x402/fetch';
import type { PaymentPayload } from '@x402/core/types';
import {
  eip3009ABI,
  isEIP3009Payload,
  type ExactEvmPayloadV2,
} from '@x402/evm';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { paymentOptions, PURCHASE_AMOUNT } from '@reactive402/shared';
import { loadTestnetTreasury } from '@reactive402/shared/testnet-server';
import { privateKeyToAccount } from 'viem/accounts';
import {
  formatUnits,
  getAddress,
  isHash,
  parseSignature,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';

interface ExpectedPayment {
  asset: Address;
  payTo: Address;
  maximum: bigint;
  exact?: boolean;
  domain?: { name: string; version: string };
  scope?: {
    deploymentId: Hex;
    merchantId: Hex;
    endpointId: string;
    revision: string;
  };
}

export async function buyReport(
  url: string,
  chainId: number,
  key: Hex,
  expectedPayment?: ExpectedPayment,
  review?: (payment: PaymentPayload) => Promise<void>,
) {
  const network = `eip155:${chainId}` as const;
  const client = new x402Client().register(
    network,
    new ExactEvmScheme(privateKeyToAccount(key)),
  );
  if (expectedPayment) {
    const { asset, payTo, maximum, exact, domain, scope } = expectedPayment;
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
              requirement.extra?.version === domain.version)) &&
          (!scope ||
            (requirement.extra?.merchantId === scope.merchantId &&
              requirement.extra?.deploymentId === scope.deploymentId &&
              requirement.extra?.endpointId === scope.endpointId &&
              requirement.extra?.revision === scope.revision)),
      ),
    );
  }
  if (review)
    client.onAfterPaymentCreation(({ paymentPayload }) =>
      review(paymentPayload),
    );
  return wrapFetchWithPayment(fetch, client)(url);
}

async function reviewSponsorship(
  rpc: PublicClient,
  sponsor: Address,
  payment: PaymentPayload,
) {
  const payload = payment.payload as ExactEvmPayloadV2;
  if (!isEIP3009Payload(payload))
    throw new Error('Expected a USDC authorization');
  const { authorization: auth, signature } = payload;
  if (!signature) throw new Error('Expected a signed USDC authorization');
  const sig = parseSignature(signature);
  const gas = await rpc.estimateContractGas({
    account: sponsor,
    address: getAddress(payment.accepted.asset),
    abi: eip3009ABI,
    functionName: 'transferWithAuthorization',
    args: [
      getAddress(auth.from),
      getAddress(auth.to),
      BigInt(auth.value),
      BigInt(auth.validAfter),
      BigInt(auth.validBefore),
      auth.nonce,
      sig.v !== undefined ? Number(sig.v) : sig.yParity + 27,
      sig.r,
      sig.s,
    ],
  });
  console.log(
    `Settlement network ${payment.accepted.network}, sponsor ${sponsor}`,
  );
  console.log(
    `Transfer ${formatUnits(BigInt(auth.value), 6)} USDC from ${auth.from} to vault ${auth.to}`,
  );
  console.log(`${gas} gas estimated, facilitator gas limit 200000`);
  if (gas > 200_000n)
    throw new Error('Estimated gas exceeds facilitator gas limit');
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await Promise.race([
      ui.question('Submit the x402 purchase? [y/N] '),
      once(ui, 'close').then(() => ''),
    ]);
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error('Purchase declined');
  } finally {
    ui.close();
  }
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
  let review: ((payment: PaymentPayload) => Promise<void>) | undefined;
  const reviewSponsor = process.env.BUYER_REVIEW_SPONSOR;
  if (reviewSponsor && (!process.env.POOLED_DEPLOYMENT || !process.stdin.isTTY))
    throw new Error(
      'Purchase review requires a pooled deployment and an interactive terminal',
    );
  if (process.env.POOLED_DEPLOYMENT) {
    if (testnet) throw new Error('Choose one deployment');
    const { deployment, clients, loadEndpoint } =
      await pooledServiceEnvironment(
        process.env,
        (path) => readFile(path, 'utf8'),
        false,
      );
    if (
      deployment.release === 'pooled-testnet-002' &&
      process.env.ALLOW_TESTNET_PURCHASE !== 'yes'
    )
      throw new Error(
        'Set ALLOW_TESTNET_PURCHASE=yes for the public pooled report',
      );
    const resource = new URL(url);
    if (
      resource.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(resource.hostname)
    )
      throw new Error('Local pooled buyer requires loopback');
    const merchantId = /^\/merchants\/(0x[0-9a-fA-F]{64})\/report$/.exec(
      resource.pathname.replace(/^\/api\/v02(?=\/)/, ''),
    )?.[1] as Hex | undefined;
    if (!merchantId) throw new Error('Choose a merchant report path');
    const acceptance = new PooledAcceptance(
      deployment,
      clients,
      loadEndpoint,
      () => undefined,
    );
    const route = (await acceptance.read(merchantId)).accepts.find(
      ({ network }) => network === `eip155:${chainId}`,
    );
    if (!route) throw new Error('Merchant payment chain is unavailable');
    if (reviewSponsor) {
      const rpc = clients.get(chainId)!;
      if ((await rpc.getChainId()) !== chainId)
        throw new Error('Purchase review RPC has the wrong chain');
      const sponsor = getAddress(reviewSponsor);
      review = (payment) => reviewSponsorship(rpc, sponsor, payment);
    }
    expected = {
      asset: route.asset,
      payTo: route.payTo,
      maximum: PURCHASE_AMOUNT,
      exact: true,
      domain: route.extra,
      scope: route.extra,
    };
  } else if (testnet) {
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
  const response = await buyReport(url, chainId, key as Hex, expected, review);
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
    } else if (testnet || process.env.POOLED_DEPLOYMENT) {
      throw new Error('Paid response missing settlement receipt');
    }
  }
}
