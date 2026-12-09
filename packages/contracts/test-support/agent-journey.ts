// Runs against three fresh disposable local chains.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  generatePrivateKey,
  mnemonicToAccount,
  privateKeyToAccount,
  type PrivateKeyAccount,
} from 'viem/accounts';
import {
  createTestClient,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  isHash,
  parseAbi,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import {
  authorizeMerchantEndpoint,
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledAbis,
  setPolicyTypedData,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import { withPooledBrowser } from './pooled-browser-process.js';

const mnemonic = 'test test test test test test test test test test test junk';
const service = mnemonicToAccount(mnemonic, { addressIndex: 8 });
const agent = mnemonicToAccount(mnemonic, { addressIndex: 9 });
const onboardRelayer = mnemonicToAccount(mnemonic, { addressIndex: 10 });
process.env.AGENT_SERVICE_OWNER = service.address;
process.env.ONBOARD_RELAYER_PRIVATE_KEY = toHex(
  onboardRelayer.getHdKey().privateKey!,
);

interface X402PaymentRequirements {
  scheme: 'exact';
  network: `eip155:${number}`;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: {
    name: string;
    version: string;
    deploymentId: Hex;
    merchantId: Hex;
    endpointId: string;
    revision?: string;
  };
}

interface X402PaymentRequired {
  x402Version: number;
  resource?: { url: string; description?: string; mimeType?: string };
  accepts: X402PaymentRequirements[];
}

const transferWithAuthorizationTypes = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const decodeBase64Json = <T>(header: string): T =>
  JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as T;

const encodeBase64Json = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

async function createX402EvmPaymentPayload(
  signer: PrivateKeyAccount,
  accepted: X402PaymentRequirements,
  resource?: { url: string; description?: string; mimeType?: string },
) {
  const chainId = Number(accepted.network.replace('eip155:', ''));
  const nonce = toHex(randomBytes(32));
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: signer.address,
    to: getAddress(accepted.payTo),
    value: accepted.amount,
    validAfter: '0',
    validBefore: String(now + accepted.maxTimeoutSeconds),
    nonce,
  };
  const signature = await signer.signTypedData({
    domain: {
      name: accepted.extra.name,
      version: accepted.extra.version,
      chainId,
      verifyingContract: getAddress(accepted.asset),
    },
    types: transferWithAuthorizationTypes,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: getAddress(authorization.from),
      to: getAddress(authorization.to),
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });
  return {
    x402Version: 2 as const,
    ...(resource ? { resource } : {}),
    accepted,
    payload: { authorization, signature },
  };
}

type PooledFixture = Parameters<Parameters<typeof withPooledBrowser>[0]>[0];

async function runV1HermitJourney(f: PooledFixture) {
  const d = f.deployment;
  const base = d.routes[0]!;
  const unichain = d.routes[1]!;
  const baseChain = f.chainAt(base.chainId);
  const uniChain = f.chainAt(unichain.chainId);
  const lasnaChain = f.chainAt(d.coordinator.chainId);

  for (const chainId of [
    base.chainId,
    unichain.chainId,
    d.coordinator.chainId,
  ]) {
    const bal = await f.chainAt(chainId).reader.getBalance({
      address: onboardRelayer.address,
    });
    assert.ok(bal > 0n, `Relayer needs native gas on chain ${chainId}`);
  }

  // Deploy smart-contract treasury recipient on local Base (31337)
  const noFallbackArtifact = JSON.parse(
    await readFile(
      new URL(
        '../artifacts/test/NoFallbackRecipient.sol/NoFallbackRecipient.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { abi: Abi; bytecode: Hex };
  const deployHash = await baseChain.writer.deployContract({
    abi: noFallbackArtifact.abi,
    bytecode: noFallbackArtifact.bytecode,
  });
  const deployReceipt = await baseChain.reader.waitForTransactionReceipt({
    hash: deployHash,
  });
  assert.equal(deployReceipt.status, 'success');
  const mockTreasuryContract = deployReceipt.contractAddress!;
  assert.ok(mockTreasuryContract);
  const treasuryCode = await baseChain.reader.getCode({
    address: mockTreasuryContract,
  });
  assert.ok(treasuryCode && treasuryCode !== '0x');

  // Fresh external agent EOA (hermit) with USDC on Unichain (31338) ONLY and 0 native gas
  const hermit = privateKeyToAccount(generatePrivateKey());
  const hermitBuyer = privateKeyToAccount(generatePrivateKey());
  assert.equal(
    await baseChain.reader.getBalance({ address: hermit.address }),
    0n,
  );
  assert.equal(
    await uniChain.reader.getBalance({ address: hermit.address }),
    0n,
  );
  assert.equal(
    await lasnaChain.reader.getBalance({ address: hermit.address }),
    0n,
  );
  assert.equal(
    await uniChain.reader.getBalance({ address: hermitBuyer.address }),
    0n,
  );

  const mintAbi = parseAbi(['function mint(address,uint256)']);
  const mintOnUnichain = async (to: Address, amount: bigint) => {
    const hash = await uniChain.writer.writeContract({
      abi: mintAbi,
      address: unichain.token,
      functionName: 'mint',
      args: [to, amount],
    });
    const receipt = await uniChain.reader.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
  };
  await mintOnUnichain(hermit.address, 100_000n);
  await mintOnUnichain(hermitBuyer.address, 300_000n);
  assert.equal(
    await baseChain.reader.readContract({
      abi: erc20Abi,
      address: base.token,
      functionName: 'balanceOf',
      args: [hermit.address],
    }),
    0n,
  );

  // 1. GET /api/v1/manifest & GET /api/v1/quote
  const manifestRes = await fetch(new URL('/api/v1/manifest', f.appUrl));
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    coordinator: { blockTimestamp: string };
    onboarding: {
      enabled: boolean;
      feeAtomic: string;
      endpointId: string;
      acceptedChains: number[];
      sponsoredGas: { lasnaMandate: boolean; sourceVaultCreation: number[] };
    };
  };
  assert.equal(manifest.onboarding.enabled, true);
  assert.equal(manifest.onboarding.feeAtomic, '100000');
  assert.equal(manifest.onboarding.endpointId, 'v1-onboard');
  assert.ok(manifest.onboarding.acceptedChains.includes(base.chainId));
  assert.ok(manifest.onboarding.acceptedChains.includes(unichain.chainId));
  assert.equal(manifest.onboarding.sponsoredGas.lasnaMandate, true);
  assert.ok(
    manifest.onboarding.sponsoredGas.sourceVaultCreation.includes(
      unichain.chainId,
    ),
  );

  const grossLot = 300_000n;
  const quoteRes = await fetch(
    new URL(
      `/api/v1/quote?sourceChainId=${unichain.chainId}&destinationChainId=${base.chainId}&grossLot=${grossLot}`,
      f.appUrl,
    ),
  );
  assert.equal(quoteRes.status, 200);
  const quote = (await quoteRes.json()) as {
    executable: boolean;
    netCredit: string;
    reasons: string[];
  };
  assert.equal(
    quote.executable,
    true,
    `Quote not executable: ${quote.reasons.join(', ')}`,
  );
  const expectedNetCredit = BigInt(quote.netCredit);
  assert.ok(expectedNetCredit > 0n);

  // 2. GET /api/v1/onboard/preview
  const previewRes = await fetch(
    new URL(
      `/api/v1/onboard/preview?ownerAddress=${hermit.address}&sourceChainId=${unichain.chainId}`,
      f.appUrl,
    ),
  );
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as {
    deploymentId: Hex;
    merchantId: Hex;
    sourceVault: Address;
    vaultExists: boolean;
    expectedRevision: string;
    poolId: Hex;
    operatorRecipient: Address;
    eip712Domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: unknown;
  };
  assert.equal(preview.vaultExists, false);
  assert.equal(preview.expectedRevision, '0');
  const predictedVault = await uniChain.reader.readContract({
    abi: pooledAbis.PooledRouter,
    address: unichain.router,
    functionName: 'predictMerchantVault',
    args: [hermit.address],
  });
  assert.equal(preview.sourceVault.toLowerCase(), predictedVault.toLowerCase());

  // 3. Sign SetPolicy (31338 -> 31337 to mockTreasuryContract) + dynamic-pricing MerchantEndpoint
  const wallNow = BigInt(Math.floor(Date.now() / 1000));
  const coordNow = BigInt(manifest.coordinator.blockTimestamp);
  const maxNow = coordNow > wallNow ? coordNow : wallNow;
  const expiresAt = maxNow + 86_400n;
  const policyDeadline = maxNow + 3_600n;
  const maximumFee = 3_000n;
  const minimumNet = grossLot - maximumFee;

  const typed = setPolicyTypedData({
    chainId: preview.eip712Domain.chainId,
    verifyingContract: preview.eip712Domain.verifyingContract,
    deploymentId: preview.deploymentId,
    merchant: preview.merchantId,
    expectedRevision: BigInt(preview.expectedRevision),
    rules: [
      {
        poolId: preview.poolId,
        sourceChainId: BigInt(unichain.chainId),
        sourceVault: preview.sourceVault,
        destinationChainId: BigInt(base.chainId),
        destinationRecipient: mockTreasuryContract,
        operatorRecipient: preview.operatorRecipient,
        accumulationThreshold: grossLot,
        operatingFloor: 0n,
        grossLot,
        minimumNet,
        maximumFee,
        expiresAt,
      },
    ],
    deadline: policyDeadline,
  });
  assert.equal(preview.eip712Domain.name, typed.domain.name);
  assert.equal(preview.eip712Domain.version, typed.domain.version);
  assert.deepEqual(preview.types, typed.types);
  const ownerSignature = await hermit.signTypedData(typed);

  const endpointDoc = {
    deploymentId: preview.deploymentId,
    merchantId: preview.merchantId,
    endpointId: 'signal',
    owner: hermit.address,
    revision: '1',
    issuedAt: (wallNow - 300n).toString(),
    expiresAt: expiresAt.toString(),
    acceptedChainIds: [unichain.chainId],
    pricing: {
      allowDynamicPricing: true,
      defaultAmount: '50000',
      minAmount: '10000',
      maxAmount: '500000',
    },
  };
  const endpointSignature = await hermit.signMessage({
    message: merchantEndpointMessage(endpointDoc),
  });
  const onboardBody = {
    ownerAddress: hermit.address,
    sourceChainId: unichain.chainId,
    destinationChainId: base.chainId,
    destinationRecipient: mockTreasuryContract,
    operatingFloor: '0',
    accumulationThreshold: grossLot.toString(),
    grossLot: grossLot.toString(),
    minimumNet: minimumNet.toString(),
    maximumFee: maximumFee.toString(),
    expiresAt: expiresAt.toString(),
    expectedRevision: preview.expectedRevision,
    policyDeadline: policyDeadline.toString(),
    ownerSignature,
    endpoint: {
      document: endpointDoc,
      signature: endpointSignature,
    },
  };

  // 4. POST /api/v1/onboard -> 402 -> sign EIP-3009 on Unichain -> 200
  const onboardUrl = new URL('/api/v1/onboard', f.appUrl);
  const challengeRes = await fetch(onboardUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(onboardBody),
  });
  assert.equal(challengeRes.status, 402);
  const challenge = decodeBase64Json<X402PaymentRequired>(
    challengeRes.headers.get('payment-required') ?? '',
  );
  assert.equal(challenge.accepts.length, 2);
  for (const route of d.routes) {
    const option = challenge.accepts.find(
      (a) => a.network === `eip155:${route.chainId}`,
    );
    assert.ok(option, `Missing 402 option for chain ${route.chainId}`);
    assert.equal(option.amount, '100000');
    assert.equal(option.extra.endpointId, 'v1-onboard');
  }
  const uniOnboardOption = challenge.accepts.find(
    (a) => a.network === `eip155:${unichain.chainId}`,
  )!;
  const onboardPayment = await createX402EvmPaymentPayload(
    hermit,
    uniOnboardOption,
    challenge.resource,
  );
  const onboardRes = await fetch(onboardUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'PAYMENT-SIGNATURE': encodeBase64Json(onboardPayment),
    },
    body: JSON.stringify(onboardBody),
  });
  assert.equal(onboardRes.status, 200, await onboardRes.clone().text());
  const onboardReceipt = decodeBase64Json<{
    success: boolean;
    network: string;
    transaction: Hex;
  }>(onboardRes.headers.get('payment-response') ?? '');
  assert.equal(onboardReceipt.success, true);
  assert.equal(onboardReceipt.network, `eip155:${unichain.chainId}`);
  assert.ok(isHash(onboardReceipt.transaction));

  const onboarded = (await onboardRes.json()) as {
    merchantId: Hex;
    sourceVault: Address;
    policyRevision: string | null;
    endpointPublished: boolean;
    facilitatorUrl: string;
    facilitatorToken: string | null;
    x402AcceptsTemplate: Omit<X402PaymentRequirements, 'amount'>;
  };
  assert.equal(
    onboarded.sourceVault.toLowerCase(),
    preview.sourceVault.toLowerCase(),
  );
  assert.equal(onboarded.policyRevision, '1');
  assert.equal(onboarded.endpointPublished, true);
  assert.ok(onboarded.facilitatorToken, 'Missing facilitatorToken');
  assert.equal(onboarded.x402AcceptsTemplate.extra.revision, '1');
  assert.equal(
    onboarded.x402AcceptsTemplate.payTo.toLowerCase(),
    onboarded.sourceVault.toLowerCase(),
  );

  // Confirm Hermit remained completely gasless on Unichain and Lasna
  assert.equal(
    await uniChain.reader.getBalance({ address: hermit.address }),
    0n,
  );
  assert.equal(
    await lasnaChain.reader.getBalance({ address: hermit.address }),
    0n,
  );

  // 5. Settle two dynamic-priced x402 payments via facilitator into Hermit's Unichain sourceVault
  const beforeTreasuryBalance = await baseChain.reader.readContract({
    abi: erc20Abi,
    address: base.token,
    functionName: 'balanceOf',
    args: [mockTreasuryContract],
  });
  assert.equal(beforeTreasuryBalance, 0n);

  const settleCustomPayment = async (endpointId: string, amount: string) => {
    const requirements: X402PaymentRequirements = {
      ...onboarded.x402AcceptsTemplate,
      amount,
      extra: {
        ...onboarded.x402AcceptsTemplate.extra,
        endpointId,
      },
    };
    const paymentPayload = await createX402EvmPaymentPayload(
      hermitBuyer,
      requirements,
    );
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${onboarded.facilitatorToken}`,
    };
    const verifyRes = await fetch(
      new URL('/verify', onboarded.facilitatorUrl),
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          paymentPayload,
          paymentRequirements: requirements,
        }),
      },
    );
    assert.equal(verifyRes.status, 200);
    const verifyBody = (await verifyRes.json()) as {
      isValid: boolean;
      invalidReason?: string;
    };
    assert.equal(
      verifyBody.isValid,
      true,
      `Facilitator verify failed for ${endpointId}: ${verifyBody.invalidReason}`,
    );

    const settleRes = await fetch(
      new URL('/settle', onboarded.facilitatorUrl),
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          paymentPayload,
          paymentRequirements: requirements,
        }),
      },
    );
    assert.equal(settleRes.status, 200);
    const settleBody = (await settleRes.json()) as {
      success: boolean;
      network: string;
      transaction: string;
      errorReason?: string;
    };
    assert.equal(
      settleBody.success,
      true,
      `Facilitator settle failed for ${endpointId}: ${settleBody.errorReason}`,
    );
    assert.equal(settleBody.network, `eip155:${unichain.chainId}`);
    assert.ok(isHash(settleBody.transaction));
  };

  await settleCustomPayment('signal', '50000');
  await settleCustomPayment('brief', '250000');

  // 6. Wait for SweepAutomator Unichain -> Base Sweep and verify mockTreasuryContract balance on Base
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    const [state, afterTreasuryBalance, vaultBalance] = await Promise.all([
      f.treasury(),
      baseChain.reader.readContract({
        abi: erc20Abi,
        address: base.token,
        functionName: 'balanceOf',
        args: [mockTreasuryContract],
      }),
      uniChain.reader.readContract({
        abi: erc20Abi,
        address: unichain.token,
        functionName: 'balanceOf',
        args: [onboarded.sourceVault],
      }),
    ]);
    const intent = state.intents.find(
      (i) =>
        i.terms.merchantId.toLowerCase() === onboarded.merchantId.toLowerCase(),
    );
    if (
      intent &&
      intent.status === 'COMPLETED' &&
      intent.decision === 'COMMIT' &&
      intent.source === 'PAID' &&
      intent.destination === 'PAID' &&
      intent.allocated &&
      afterTreasuryBalance - beforeTreasuryBalance === expectedNetCredit
    ) {
      assert.equal(intent.terms.sourceChainId, String(unichain.chainId));
      assert.equal(intent.terms.destinationChainId, String(base.chainId));
      assert.equal(
        intent.terms.destinationRecipient.toLowerCase(),
        mockTreasuryContract.toLowerCase(),
      );
      assert.equal(BigInt(intent.terms.grossDebit), grossLot);
      assert.equal(BigInt(intent.terms.netCredit), expectedNetCredit);
      assert.equal(vaultBalance, 0n);
      console.log('Local v1 Hermit Sweep finalized', intent.matchId);
      return;
    }
    await delay(750);
  }
  throw new Error('Timed out waiting for the v1 Hermit Sweep');
}

await withPooledBrowser(async (f) => {
  const d = f.deployment;
  const base = d.routes[0]!;
  const chain = f.chainAt(base.chainId);
  const router = { address: base.router, abi: pooledAbis.PooledRouter };
  for (const route of d.routes) {
    const routeChain = f.chainAt(route.chainId);
    assert.equal(
      (
        await routeChain.reader.waitForTransactionReceipt({
          hash: await routeChain.writer.writeContract({
            address: route.router,
            abi: pooledAbis.PooledRouter,
            account: service,
            functionName: 'createMerchantVault',
          }),
        })
      ).status,
      'success',
    );
  }
  const m = derivedPooledMerchant(d.deploymentId, service.address);
  const tip = await chain.reader.getBlock();
  const document = {
    deploymentId: d.deploymentId,
    merchantId: m.merchantId,
    owner: service.address,
    endpointId: 'report' as const,
    revision: '1',
    issuedAt: (tip.timestamp - 120n).toString(),
    expiresAt: (tip.timestamp + 86400n).toString(),
    acceptedChainIds: d.routes.map((route) => route.chainId),
  };
  const endpoint = new URL(
    '/api/v02/merchants/' + m.merchantId + '/endpoint',
    f.appUrl,
  );
  const published = await fetch(endpoint, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      document,
      signature: await service.signMessage({
        message: merchantEndpointMessage(document),
      }),
    }),
  });
  assert.equal(published.status, 200, await published.text());
  await f.addBaseReceipts(agent.address, 1_010_000n);
  const directory = await mkdtemp(join(tmpdir(), 'tidepool-agent-'));
  try {
    const cli = () =>
      promisify(execFile)(
        'pnpm',
        [
          '--filter',
          '@reactive402/merchant-api',
          'exec',
          'node',
          '--import',
          'tsx',
          'src/agent-client.ts',
        ],
        {
          env: {
            ...process.env,
            AGENT_ENTRY_URL: new URL('/api/v02/agent', f.appUrl).href,
            AGENT_JOURNAL: join(directory, 'job.json'),
            AGENT_PRIVATE_KEY: toHex(agent.getHdKey().privateKey!),
            RPC_URLS_JSON: JSON.stringify(Object.fromEntries(f.urls)),
            AGENT_REQUEST_JSON: JSON.stringify({
              floor: '0',
              trigger: '10000',
              lot: '10000',
              maximumFee: '100',
              validityHours: 24,
              deposit: {
                chainId: base.chainId,
                amount: '1000000',
                minimumShares: '1',
              },
            }),
            AGENT_GAS_LIMITS_JSON: JSON.stringify(
              Object.fromEntries(
                [...f.urls.keys()].map((id) => [id, '1000000000000000000']),
              ),
            ),
          },
          timeout: 120_000,
        },
      );
    await cli();
    await cli();
    const db = new DatabaseSync(join(directory, 'job.json'), {
      readOnly: true,
    });
    const row = db.prepare('SELECT state FROM run WHERE id=1').get();
    db.close();
    const { job } = JSON.parse(String(row?.state)) as {
      job: {
        jobId: string;
        accessToken: string;
        paymentReceipt: { network: string; transaction: string };
      };
    };
    const serviceVault = await chain.reader.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [m.merchantId],
    });
    const receiptUrl = new URL(
      `/api/v02/merchants/${m.merchantId}/receipts`,
      f.appUrl,
    );
    const list = await fetch(receiptUrl);
    assert.equal(list.status, 200);
    const expectedReceipt = {
      chainId: base.chainId,
      transactionHash: job.paymentReceipt.transaction.toLowerCase(),
      vault: serviceVault,
      amount: '10000',
      service: 'Tidepool treasury setup',
    };
    assert.equal(job.paymentReceipt.network, `eip155:${base.chainId}`);
    assert.deepEqual((await list.json()).receipts, [expectedReceipt]);
    const detail = await fetch(
      receiptUrl.href + `/${base.chainId}/${expectedReceipt.transactionHash}`,
    );
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()).receipts, [expectedReceipt]);
    const statusUrl = new URL(
      '/api/v02/treasury-setups/' + job.jobId,
      f.appUrl,
    );
    const agentMerchant = derivedPooledMerchant(d.deploymentId, agent.address);
    const id = agentMerchant.merchantId;
    const agentEndpointRes = await fetch(
      new URL(`/api/v02/merchants/${id}/endpoint`, f.appUrl),
    );
    assert.equal(agentEndpointRes.status, 200, 'Agent endpoint missing');
    const signedEndpoint =
      (await agentEndpointRes.json()) as SignedMerchantEndpoint;
    assert.ok(signedEndpoint?.document && signedEndpoint?.signature);
    const baseTip = await chain.reader.getBlock();
    const wallNow = BigInt(Math.floor(Date.now() / 1000));
    const authorizedEndpoint = await authorizeMerchantEndpoint(
      d,
      agentMerchant,
      signedEndpoint,
      baseTip.timestamp > wallNow ? baseTip.timestamp : wallNow,
    );
    assert.deepEqual(authorizedEndpoint.acceptedChainIds, [31337]);
    assert.equal(authorizedEndpoint.treasury?.policyRevision, '1');
    const vault = await chain.reader.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [id],
    });
    assert.notEqual(vault, zeroAddress);
    const register = {
      abi: pooledAbis.PoolShareRegister,
      address: d.pool.shareRegister,
    };
    await f.advanceEpoch();
    assert(
      (await f.chainAt(d.coordinator.chainId).reader.readContract({
        ...register,
        functionName: 'shares',
        args: [agent.address],
      })) > 0n,
    );
    const lasnaUrl = f.urls.get(d.coordinator.chainId)!;
    const lasnaTest = createTestClient({
      chain: defineChain({
        id: d.coordinator.chainId,
        name: 'Local ' + d.coordinator.chainId,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [lasnaUrl] } },
      }),
      mode: 'hardhat',
      transport: http(lasnaUrl),
    });
    await lasnaTest.increaseTime({ seconds: 125 });
    await lasnaTest.mine({ blocks: 1 });
    await f.buyReport(id);
    let finalized = false;
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      const res = await fetch(statusUrl, {
        headers: { Authorization: 'Bearer ' + job.accessToken },
      });
      if (res.status === 200) {
        const { status } = await res.json();
        if (
          status.sweep.state === 'finalized' &&
          status.sweep.allocated &&
          status.sweep.sourceDebit &&
          status.sweep.destinationPayment &&
          status.sweep.allocation &&
          BigInt(status.liquidity.creditedShares ?? 0) > 0n
        ) {
          console.log('Local agent Sweep finalized', status.sweep.matchId);
          finalized = true;
          break;
        }
      }
      await delay(750);
    }
    if (!finalized) {
      throw new Error('Timed out waiting for the agent Sweep');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  await runV1HermitJourney(f);
}, 2000);
