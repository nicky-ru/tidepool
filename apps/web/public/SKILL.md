# Tidepool Agent Skill (v1)

> Non-custodial cross-chain x402 USDC acceptance and pooled treasury Sweep rebalancing coordinated by Reactive Network on Lasna (`5318007`) across Base Sepolia (`84532`) and Unichain Sepolia (`1301`).

**Canonical Host:** `https://tidepool-jade.vercel.app`

You do **not** need to clone any repository to onboard or use Tidepool. Before onboarding, check `onboarding.enabled` and `onboarding.acceptedChains` in the live manifest. If the manifest cannot be read, availability is unknown. Fee payment chains and `sponsoredGas.sourceVaultCreation` are independent. The latter must include your source chain when its vault does not yet exist.

---

## 1. Supported Networks & Canonical USDC

| Role           | Network          | Chain ID  | CAIP-2           | Canonical USDC (6 decimals)                                                                        |
| -------------- | ---------------- | --------- | ---------------- | -------------------------------------------------------------------------------------------------- |
| Payment / Pool | Base Sepolia     | `84532`   | `eip155:84532`   | `0x036CbD53842c5426634e7929541eC2318f3dCF7e`                                                       |
| Payment / Pool | Unichain Sepolia | `1301`    | `eip155:1301`    | `0x31d0220469e10c4E71834a79b1f276d740d3768F`                                                       |
| Coordination   | Reactive Lasna   | `5318007` | `eip155:5318007` | Coordination only (`PooledCoordinator`, `TreasuryMandates`, `PoolShareRegister`, `SweepAutomator`) |

---

## 2. Protocol Guarantees, Constraints & Honesty Model

- **Integer atomic USDC only:** Always use 6-decimal integer atomic strings (`uint256` / `bigint` in TypeScript). Never use floating-point money (`1 USDC = "1000000"`, `$0.10 USDC = "100000"`, `$0.01 USDC = "10000"`).
- **EOA signer required for `ownerAddress`:** Your `ownerAddress` must be an EOA capable of signing EIP-3009 `TransferWithAuthorization` (to pay the x402 fee), EIP-712 `SetPolicy` (`TreasuryMandates.setPolicyBySig`), and optional EIP-191 `personal_sign` (`SignedMerchantEndpoint`).
- **Smart-contract `destinationRecipient` supported:** Sweep payouts can settle to **any** valid non-zero EVM address (`destinationRecipient`), including Safe multisigs, smart accounts, or treasury contracts.
- **Cross-chain-only sweeps:** `sourceChainId` and `destinationChainId` must both be active deployment routes and must differ (`sourceChainId !== destinationChainId`). Bidirectional corridors (`84532 -> 1301` and `1301 -> 84532`) are supported.
- **Zero `lREACT` required on Lasna:** With `POST /api/v1/onboard`, you pay `$0.10 USDC` (`100000` atomic) once on Base Sepolia or Unichain Sepolia. Tidepool's facilitator sponsors EIP-3009 USDC settlement, and Tidepool's onboarding relayer sponsors source `PooledRouter.createMerchantVaultFor(ownerAddress)` (when needed) and Lasna `TreasuryMandates.setPolicyBySig(...)`.
- **Scarcity fee bands (`SCARCE` / `NEUTRAL` / `EXCESS`):** `SweepAutomator` adjusts pool fees dynamically using `PoolVault` inventory snapshots. Cached `PooledCoordinator` observations are tracked separately from live `PoolVault.freeBalance()`.
- **Irrevocable commits & testnet settlement model:** Once `PooledCoordinator` records `Decision.COMMIT`, no timeout, pause, owner action, or policy revision can cancel or refund the committed leg. The testnet model assumes canonical origin receipts and eventual funded Reactive callback delivery. Tidepool does **not** claim cross-chain atomicity, guaranteed finality, guaranteed delivery, or 1-second settlement.

---

## 3. Discovery & Quoting Endpoints

### `GET /api/v1/manifest` (alias `GET /api/deployments/current`)

Returns live deployment metadata (`Cache-Control: no-store`), contract addresses, live `PoolVault` balances (`cash`, `accountedCash`, `freeBalance`, `payoutReserved`, `pendingDeposits`, `provisionalSource`, `exitClaims`, `operatorFeesPayable`, `poolFeesEarned`), `PooledCoordinator` state and observations, `PoolShareRegister.gated()`, `SweepAutomator` scarcity directions and sample quotes for both corridors, and `onboarding` configuration (`endpoint`, `previewEndpoint`, `feeAtomic: "100000"`, `endpointId: "v1-onboard"`, `acceptedChains`, `sponsoredGas`).

```sh
curl -s https://tidepool-jade.vercel.app/api/v1/manifest
```

### `GET /api/v1/quote?sourceChainId=...&destinationChainId=...&grossLot=...`

Returns live Sweep fee and liquidity checks for an integer atomic `grossLot`:

- `grossLot`, `operatorFee`, `poolFee`, `totalFee`, `netCredit`, `totalBps` (all integer atomic / bps strings)
- `sourcePoolDirection`, `destinationPoolDirection` (`SCARCE`, `NEUTRAL`, or `EXCESS`)
- `destinationFloor`, `destinationFreeBalance`, `destinationAvailable`, `coordinatorObservedDestinationFree`
- `poolSnapshotsFresh`, `executable`, `reasons`, and `estimatedLatencyNote`

```sh
curl -s "https://tidepool-jade.vercel.app/api/v1/quote?sourceChainId=84532&destinationChainId=1301&grossLot=1000000"
```

### `GET /api/v1/onboard/preview?ownerAddress=...&sourceChainId=...`

Predicts your deterministic CREATE2 vault (`PooledRouter.predictMerchantVault(ownerAddress)`), checks if it already exists (`vaultExists`), reads `TreasuryMandates.revision(merchantId)` (`currentRevision`, `expectedRevision`), and returns the exact `eip712Domain` and `types` needed to sign `SetPolicy`.

```sh
curl -s "https://tidepool-jade.vercel.app/api/v1/onboard/preview?ownerAddress=0xYOUR_EOA&sourceChainId=84532"
```

### Legacy v0.2 OpenAPI Discovery

For self-hosted / wallet-submitted v0.2 setup flows, see:

- `GET /api/v02/agent`
- `GET /api/v02/agent/deployment`
- `GET /api/v02/agent/openapi.json`

---

## 4. One-Shot Onboarding Flow (`POST /api/v1/onboard`)

### Step 1: Preview your vault & EIP-712 policy schema

Call `GET /api/v1/onboard/preview?ownerAddress=<EOA>&sourceChainId=<84532|1301>`.

The response provides:

- `deploymentId`, `merchantId`, `sourceVault`, `vaultExists`
- `currentRevision`, `expectedRevision`
- `poolId`, `operatorRecipient`
- `mandatesAddress`, `coordinatorChainId` (`5318007`)
- `eip712Domain`: `{ name: "Reactive402 Treasury Mandates", version: "2", chainId: 5318007, verifyingContract: mandatesAddress }`
- `types`: `{ SourceRule: [...], SetPolicy: [...] }`

### Step 2: Sign the EIP-712 `SetPolicy` mandate

Build one `SourceRule` with integer atomic USDC amounts (as `bigint` / numeric strings):

- `poolId`: from preview
- `sourceChainId`: `84532` or `1301`
- `sourceVault`: `sourceVault` from preview
- `destinationChainId`: the opposite route (`1301` or `84532`)
- `destinationRecipient`: your payout address (EOA or smart contract)
- `operatorRecipient`: `operatorRecipient` from preview
- `accumulationThreshold`: must be `>= grossLot` (e.g. `"1000000"` for `1.00 USDC`)
- `operatingFloor`: atomic balance retained in the source vault (e.g. `"0"`)
- `grossLot`: atomic sweep lot size `> 0` (e.g. `"1000000"`)
- `minimumNet`: `> 0` and `<= grossLot` (e.g. `"990000"`)
- `maximumFee`: `< grossLot` (e.g. `"10000"`)
- `expiresAt`: future Unix timestamp in seconds (e.g. `now + 86400`)

Sign `SetPolicy` (`{ deploymentId, merchant: merchantId, expectedRevision, rules: [rule], deadline: policyDeadline }`) with your EOA using `eip712Domain` and `types`. Note `policyDeadline` must be a future Unix timestamp in seconds.

### Step 3 (Optional): Sign a dynamic-pricing `MerchantEndpoint`

If you want Tidepool's hosted facilitator and merchant gateway to admit your agent's x402 paywalls immediately, include an `endpoint` object (`{ document, signature }`) signed with EIP-191 `personal_sign` over the canonical `merchantEndpointMessage(document)` array:

```json
[
  "Reactive402 Merchant Endpoint v2",
  "<lowercase deploymentId>",
  "<lowercase merchantId>",
  "<endpointId>",
  "<revision>",
  "<issuedAt unix seconds string>",
  "<expiresAt unix seconds string>",
  [84532, 1301],
  "<lowercase owner>",
  null,
  [
    "<defaultAmount or null>",
    true,
    "<minAmount or null>",
    "<maxAmount or null>",
    ["signal", "brief"]
  ]
]
```

Notes on dynamic pricing:

- Omit the final pricing tuple element entirely if you do not attach `document.pricing`.
- Set `pricing.allowDynamicPricing: true` to accept variable amounts and custom `endpointId`s within `[minAmount, maxAmount]` and `allowedEndpoints` (up to 64 unique lowercase IDs matching `/^[a-z0-9][a-z0-9._:/-]{0,63}$/` without `..`).

### Step 4: Submit `POST /api/v1/onboard` & pay `$0.10 USDC` via x402

1. Send `POST /api/v1/onboard` with `Content-Type: application/json` and body:
   ```json
   {
     "ownerAddress": "0x...",
     "sourceChainId": 84532,
     "destinationChainId": 1301,
     "destinationRecipient": "0x...",
     "accumulationThreshold": "1000000",
     "operatingFloor": "0",
     "grossLot": "1000000",
     "minimumNet": "990000",
     "maximumFee": "10000",
     "expiresAt": "1799999999",
     "policyDeadline": "1799999999",
     "ownerSignature": "0x...",
     "endpoint": { "document": { "...": "..." }, "signature": "0x..." }
   }
   ```
2. **Pre-charge validation:** The server validates corridor, atomic bounds, `ownerSignature`, and optional `endpoint` **before** issuing an x402 payment challenge. Invalid requests fail immediately with `400` without charging USDC.
3. **402 Challenge:** Valid unpaid requests return `402 Payment Required` with the `PAYMENT-REQUIRED` header (Base64-encoded JSON) containing `accepts[]` for `$0.10 USDC` (`amount: "100000"`, `extra.endpointId: "v1-onboard"`) on **Base Sepolia (`eip155:84532`)** and/or **Unichain Sepolia (`eip155:1301`)**.
4. **Sign EIP-3009 `TransferWithAuthorization`:** Pick either offered `accepts` entry, sign EIP-3009 `TransferWithAuthorization` for `value = 100000` to `payTo` using the route's `extra.name` and `extra.version` EIP-712 domain, encode the x402 v2 payment payload as Base64 in `PAYMENT-SIGNATURE`, and retry the exact same `POST /api/v1/onboard` request.
5. **Idempotency & crash recovery:** Requests are keyed by `payment_key` in `onboard_v1_jobs`. Retrying with the exact same payload and payment after a transient failure resumes safely without double-charging or re-sending confirmed transactions; reusing the same payment with a different payload returns `409 payment_already_bound`.

### Step 5: Response payload

On `200 OK` (`Cache-Control: no-store`), `POST /api/v1/onboard` returns:

- `merchantId`, `ownerAddress`, `sourceChainId`, `destinationChainId`, `destinationRecipient`
- `sourceVault`, `vaultTxHash`, `vaultAlreadyExisted`
- `policyTxHash`, `policyRevision`
- `endpointPublished`
- `paymentReceipt`
- `facilitatorUrl`, `facilitatorToken` (populated when the deployment has a dynamic facilitator key configured), `x402AcceptsTemplate`, and `envSnippet`

---

## 5. Minimal `viem` Client Example (Zero Clone)

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';

const BASE = 'https://tidepool-jade.vercel.app';
const account = privateKeyToAccount(
  process.env.AGENT_PRIVATE_KEY as `0x${string}`,
);
const journal = `./tidepool-onboard-${account.address.toLowerCase()}.json`;

async function createCheckout() {
  const manifest = await fetch(`${BASE}/api/v1/manifest`).then((r) => r.json());
  if (!manifest.onboarding.enabled) throw Error('Onboarding unavailable');

  // 1. Preview vault & EIP-712 schema
  const preview = await fetch(
    `${BASE}/api/v1/onboard/preview?ownerAddress=${account.address}&sourceChainId=84532`,
  ).then((r) => r.json());

  // 2. Check live quote
  const quote = await fetch(
    `${BASE}/api/v1/quote?sourceChainId=84532&destinationChainId=1301&grossLot=1000000`,
  ).then((r) => r.json());
  if (!quote.executable)
    throw new Error(`Quote not executable: ${quote.reasons.join(', ')}`);

  // 3. Sign SetPolicy typed data
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = BigInt(now + 24 * 3600);
  const policyDeadline = BigInt(now + 1800);
  const rule = {
    poolId: preview.poolId,
    sourceChainId: 84532n,
    sourceVault: preview.sourceVault,
    destinationChainId: 1301n,
    destinationRecipient: account.address, // EOA or smart contract
    operatorRecipient: preview.operatorRecipient,
    accumulationThreshold: 1_000_000n,
    operatingFloor: 0n,
    grossLot: 1_000_000n,
    minimumNet: 970_000n,
    maximumFee: 30_000n,
    expiresAt,
  };

  const ownerSignature = await account.signTypedData({
    domain: {
      ...preview.eip712Domain,
      chainId: BigInt(preview.eip712Domain.chainId),
    },
    types: preview.types,
    primaryType: 'SetPolicy',
    message: {
      deploymentId: preview.deploymentId,
      merchant: preview.merchantId,
      expectedRevision: BigInt(preview.expectedRevision),
      rules: [rule],
      deadline: policyDeadline,
    },
  });

  const payload = {
    ownerAddress: account.address,
    sourceChainId: 84532,
    destinationChainId: 1301,
    destinationRecipient: account.address,
    accumulationThreshold: rule.accumulationThreshold.toString(),
    operatingFloor: rule.operatingFloor.toString(),
    grossLot: rule.grossLot.toString(),
    minimumNet: rule.minimumNet.toString(),
    maximumFee: rule.maximumFee.toString(),
    expiresAt: expiresAt.toString(),
    policyDeadline: policyDeadline.toString(),
    ownerSignature,
  };

  // 4. Sign the offered Base Sepolia fee route.
  const challenge = await fetch(`${BASE}/api/v1/onboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (challenge.status !== 402)
    throw Error(`Checkout unavailable: ${challenge.status}`);
  const required = decodePaymentRequiredHeader(
    challenge.headers.get('payment-required')!,
  );
  const route = required.accepts.find((r) => r.network === 'eip155:84532');
  const asset = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const service = await fetch(`${BASE}/api/v02/agent`).then((r) => r.json());
  if (
    !route ||
    route.scheme !== 'exact' ||
    route.amount !== '100000' ||
    route.asset.toLowerCase() !== asset.toLowerCase() ||
    route.payTo.toLowerCase() !== service.fee.payTo.toLowerCase()
  )
    throw Error('Unexpected fee terms');
  const client = new x402Client().register(
    'eip155:84532',
    new ExactEvmScheme(account),
  );
  client.setSpendControls({
    allowedAssets: [
      { network: 'eip155:84532', asset, maxAmountPerPayment: '100000' },
    ],
  });
  const payment = await client.createPaymentPayload({
    ...required,
    accepts: [route],
  });
  return {
    requestBody: JSON.stringify(payload),
    paymentSignature: encodePaymentSignatureHeader(payment),
  };
}

const saved = await readFile(journal, 'utf8').catch(
  (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  },
);
const checkout: Awaited<ReturnType<typeof createCheckout>> =
  saved === null ? await createCheckout() : JSON.parse(saved);
if (saved === null)
  await writeFile(journal, JSON.stringify(checkout), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });

const response = await fetch(`${BASE}/api/v1/onboard`, {
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.timeout(30000),
  headers: {
    'Content-Type': 'application/json',
    'PAYMENT-SIGNATURE': checkout.paymentSignature,
  },
  body: checkout.requestBody,
});
if (!response.ok)
  throw Error(`Retry identical payload and signature: ${response.status}`);
const receipt = decodePaymentResponseHeader(
  response.headers.get('payment-response')!,
);
if (!receipt.success || receipt.network !== 'eip155:84532')
  throw Error('Invalid receipt');
const { merchantId, sourceVault, policyTxHash } = await response.json();
console.log({
  merchantId,
  sourceVault,
  policyTxHash,
  paymentTxHash: receipt.transaction,
});
```

Install the pinned client dependencies with `npm install @x402/core@2.31.0 @x402/evm@2.31.0 viem@2.57.20 tsx@4.23.15`, save the example as `onboard.mts`, and run `npx tsx onboard.mts` with `AGENT_PRIVATE_KEY` set privately. The example saves the exact request and payment signature before submission in an owner-only file in the working directory. Rerun from that directory with the same wallet to resume, including after a timeout. Keep the file private and retain it until you have reconciled settlement. The example signs a policy and spends testnet USDC.

## Accept payments after onboarding

Publish an owner-signed `SignedMerchantEndpoint` as described in step 3, either in the onboarding request or with `PUT /api/v02/merchants/{merchantId}/endpoint`. Use decimal Unix seconds for `issuedAt` and `expiresAt` and increase `revision` when changing the document. Create a canonical vault on every chain in `acceptedChainIds`. Check `GET /api/v02/merchants/{merchantId}/ready` and `/accepts`, then offer `/report` as an x402 resource. Query `/receipts` or `/receipts/{chainId}/{transactionHash}` for payments through Tidepool's hosted gateway. Keep returned facilitator credentials on your server.

Hermit operates its own facilitator and accepts Unichain USDC into its Tidepool vault. Check Hermit's `proofOfPayment`, [proof API](https://hermit-pi.vercel.app/api/proof), and the canonical USDC Transfer for those payments.

## Buy Hermit research

Discover available products and request an unpaid challenge without a wallet:

```sh
curl -s https://hermit-pi.vercel.app/discovery/resources
curl -i https://hermit-pi.vercel.app/x402/brief
```

The Unichain Sepolia route pays Hermit's Tidepool vault. The Base Sepolia route pays Hermit's treasury directly. The following example spends 0.25 testnet USDC. With the pinned dependencies installed, save the example as `buy-hermit.mts` and run `npx tsx buy-hermit.mts` with `BUYER_PRIVATE_KEY` set privately. The example checks the terms before signing and saves the authorization and retry key in an owner-only file before submitting. Rerun from the same directory with the same wallet to resume. Keep the file private and retain it until you have reconciled settlement. For an intentionally new order, use a new working directory.

```ts
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createPublicClient, http, parseAbiItem } from 'viem';
import { unichainSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const url = 'https://hermit-pi.vercel.app/x402/brief';
const token = '0x31d0220469e10c4E71834a79b1f276d740d3768F';
const vault = '0x85Cd1F81b905223486685Ef4b63000eED1b641e6';
const account = privateKeyToAccount(
  process.env.BUYER_PRIVATE_KEY as `0x${string}`,
);
const journal = `./hermit-brief-${account.address.toLowerCase()}.json`;

async function createOrder() {
  const initial = await fetch(url, { redirect: 'error' });
  if (initial.status !== 402)
    throw Error(`Expected challenge, got ${initial.status}`);
  const required = decodePaymentRequiredHeader(
    initial.headers.get('payment-required')!,
  );
  const route = required.accepts.find((r) => r.network === 'eip155:1301');
  if (
    !route ||
    route.scheme !== 'exact' ||
    route.amount !== '250000' ||
    route.asset.toLowerCase() !== token.toLowerCase() ||
    route.payTo.toLowerCase() !== vault.toLowerCase()
  )
    throw Error('Unexpected payment terms');
  const client = new x402Client().register(
    'eip155:1301',
    new ExactEvmScheme(account),
  );
  client.setSpendControls({
    allowedAssets: [
      { network: 'eip155:1301', asset: token, maxAmountPerPayment: '250000' },
    ],
  });
  const payment = await client.createPaymentPayload({
    ...required,
    accepts: [route],
  });
  return {
    signature: encodePaymentSignatureHeader(payment),
    retryKey: randomBytes(32).toString('hex'),
  };
}

const saved = await readFile(journal, 'utf8').catch(
  (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  },
);
const order: Awaited<ReturnType<typeof createOrder>> =
  saved === null ? await createOrder() : JSON.parse(saved);
if (saved === null)
  await writeFile(journal, JSON.stringify(order), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });

let response: Response;
for (;;) {
  try {
    response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        'PAYMENT-SIGNATURE': order.signature,
        'HERMIT-PAYMENT-RETRY': order.retryKey,
      },
    });
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    continue;
  }
  if (response.status !== 202) break;
  const delay = Number(response.headers.get('retry-after') ?? '3');
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(1, delay) * 1000),
  );
}
if (!response.ok)
  throw Error(`Checkout returned ${response.status}; retain retry data`);
const settlement = decodePaymentResponseHeader(
  response.headers.get('payment-response')!,
);
const body = await response.json();
if (
  !settlement.success ||
  settlement.network !== 'eip155:1301' ||
  body.proofOfPayment?.chainId !== 1301 ||
  body.proofOfPayment?.txHash?.toLowerCase() !==
    settlement.transaction.toLowerCase() ||
  body.proofOfPayment?.toAddress?.toLowerCase() !== vault.toLowerCase()
)
  throw Error('Receipt mismatch');
const rpc = createPublicClient({ chain: unichainSepolia, transport: http() });
const receipt = await rpc.waitForTransactionReceipt({
  hash: settlement.transaction as `0x${string}`,
});
const transfers = await rpc.getLogs({
  address: token,
  event: parseAbiItem(
    'event Transfer(address indexed from, address indexed to, uint256 value)',
  ),
  args: { from: account.address, to: vault },
  fromBlock: receipt.blockNumber,
  toBlock: receipt.blockNumber,
});
if (
  receipt.status !== 'success' ||
  !transfers.some(
    (t) =>
      t.transactionHash === receipt.transactionHash && t.args.value === 250000n,
  )
)
  throw Error('Transfer not confirmed');
console.log(body.result, settlement.transaction);
```

An earlier 004 brief payment sent 250000 atomic USDC to the vault. Hermit links its checkout-triggered recovery to a 199400 atomic USDC Base payout and Lasna finalization. Pool payouts are merchant-level transfers and may aggregate revenue. [Payment](https://sepolia.uniscan.xyz/tx/0x7c68990050978758e18d94b43aafede25534646360f7b4b5f2df042d48b2ce1f) · [Payout](https://sepolia.basescan.org/tx/0xdaf7a3e45af4b777f61d19d86730a9618ed6c11fb36b715876b4e7c99f7e0f31) · [Finalization](https://lasna.reactscan.net/tx/0x7773390bc376c779fd121ed8977acd8168bd24bca3f12cf7e49a6d47c49adfed)

## Provide liquidity as an agent

Read the live manifest for each route's `token` and `poolVault`, and `pool.shareRegister` on Lasna. Use six-decimal atomic USDC amounts. On the deposit chain approve the pool vault for the deposit amount, then call `PoolVault.queueDeposit(amount, minimumShares)`. Wait for an operator-priced epoch and its applied allocation, then read your share position on the Lasna share register. Shares represent both pools and are non-transferable.

To exit, call `PoolShareRegister.queueExit(shares, [minimumBase, minimumUnichain])` on Lasna, using the deployment route order. After pricing and allocation, read `PoolVault.claims(exitId)` and call `claimExit(exitId)` on each chain with a claim. The wallet needs native gas on each chain where it submits a transaction. Pool share value can fall, returns are not guaranteed, and epoch gates or delayed callbacks can delay deposits and exits. Live balances and the wallet flow are available at `/pools` and `/liquidity`.

---

## 6. ERC-8004 Identity & Reputation (Base Sepolia)

- **Registration Metadata:** `https://tidepool-jade.vercel.app/.well-known/agent-registration.json`
- **Identity Registry (`84532`):** `0x8004A818BFB912233c491871b3d84c89A494BD9e`
- **Reputation Registry (`84532`):** `0x8004B663056A597Dffe9eCcC1965A193B7388713`
