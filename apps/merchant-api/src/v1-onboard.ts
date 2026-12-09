import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Express, Request, Response, Router } from 'express';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  authorizeMerchantEndpoint,
  derivedPooledMerchant,
  isPositiveUint256,
  merchantEndpointMessage,
  pooledAbis,
  setPolicyTypedData,
  type MandateSourceRule,
  type PooledAcceptance,
  type PooledDeployment,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import { pooledFacilitatorCredential } from '@reactive402/shared/testnet-server';
import {
  createWalletClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  isHash,
  maxUint256,
  parseEventLogs,
  verifyTypedData,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { OnboardV1Store } from './agent-store.js';
import {
  FacilitatorGateway,
  type RecoverableFacilitatorClient,
} from './gateway.js';
import type { EndpointStore } from './pooled-endpoints.js';
import {
  createV1Router,
  relayerKeyForChain,
  type V1ManifestOptions,
} from './v1-manifest.js';

const ONBOARD_FEE_ATOMIC = '100000';
const ONBOARD_ENDPOINT_ID = 'v1-onboard';
const MIN_AUTOMATOR_POLICY_GAS = 1_500_000n;

class OnboardError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RelayerWalletClient {
  address: Address;
  writeContract(args: {
    address: Address;
    abi: Abi;
    functionName: string;
    args?: readonly unknown[];
    gas?: bigint;
  }): Promise<Hex>;
}

export interface V1OnboardOptions {
  deployment: PooledDeployment;
  clients: ReadonlyMap<number, PublicClient>;
  onboardStore?: OnboardV1Store;
  endpointStore?: EndpointStore | null;
  acceptance?: PooledAcceptance;
  facilitatorUrl?: string;
  dynamicKey?: string | undefined;
  gateway?: RecoverableFacilitatorClient;
  createRelayerClient?: (
    chainId: number,
    privateKey: Hex,
  ) => RelayerWalletClient;
  env?: Record<string, string | undefined>;
  now?: () => number;
  publicOnboardUrl?: string;
}

interface ParsedOnboardInput {
  ownerAddress: Address;
  sourceChainId: number;
  destinationChainId: number;
  destinationRecipient: Address;
  operatingFloor: string;
  accumulationThreshold: string;
  grossLot: string;
  minimumNet: string;
  maximumFee: string;
  expiresAt: string;
  rawExpectedRevision: string | undefined;
  policyDeadline: string;
  ownerSignature: Hex;
  endpoint: SignedMerchantEndpoint | undefined;
  requestHash: string;
}

function isUint256String(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^(0|[1-9][0-9]{0,77})$/.test(v) &&
    BigInt(v) <= maxUint256
  );
}

function isNonZeroAddress(v: unknown): v is Address {
  return (
    typeof v === 'string' && isAddress(v) && !isAddressEqual(v, zeroAddress)
  );
}

function defaultRelayerFactory(
  clients: ReadonlyMap<number, PublicClient>,
): (chainId: number, privateKey: Hex) => RelayerWalletClient {
  return (chainId, privateKey) => {
    const publicClient = clients.get(chainId);
    if (!publicClient?.chain) {
      throw new OnboardError(503, 'onboard_rpc_unavailable');
    }
    const account = privateKeyToAccount(privateKey);
    const transportUrl = publicClient.chain.rpcUrls.default.http[0];
    const walletClient = createWalletClient({
      account,
      chain: publicClient.chain,
      transport: http(transportUrl, { timeout: 20_000, retryCount: 1 }),
    });
    return {
      address: account.address,
      writeContract: (args) =>
        walletClient.writeContract({
          ...args,
          account,
          chain: publicClient.chain,
        }),
    };
  };
}

function parseOnboardInput(
  body: unknown,
  deployment: PooledDeployment,
): ParsedOnboardInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new OnboardError(400, 'invalid_onboard_request');
  }
  const raw = body as Record<string, unknown>;
  if (!isNonZeroAddress(raw.ownerAddress)) {
    throw new OnboardError(400, 'invalid_owner_address');
  }
  const ownerAddress = getAddress(raw.ownerAddress);
  const sourceChainId = Number(raw.sourceChainId);
  const destinationChainId = Number(raw.destinationChainId);
  if (
    !Number.isInteger(sourceChainId) ||
    !Number.isInteger(destinationChainId) ||
    sourceChainId === destinationChainId ||
    !deployment.routes.some((r) => r.chainId === sourceChainId) ||
    !deployment.routes.some((r) => r.chainId === destinationChainId)
  ) {
    throw new OnboardError(400, 'invalid_corridor');
  }

  const rawRecipient = raw.destinationRecipient ?? ownerAddress;
  if (!isNonZeroAddress(rawRecipient)) {
    throw new OnboardError(400, 'invalid_destination_recipient');
  }
  const destinationRecipient = getAddress(rawRecipient);

  const operatingFloor =
    raw.operatingFloor === undefined ? '0' : raw.operatingFloor;
  if (!isUint256String(operatingFloor)) {
    throw new OnboardError(400, 'invalid_operating_floor');
  }
  if (typeof raw.grossLot !== 'string' || !isPositiveUint256(raw.grossLot)) {
    throw new OnboardError(400, 'invalid_gross_lot');
  }
  if (
    typeof raw.accumulationThreshold !== 'string' ||
    !isPositiveUint256(raw.accumulationThreshold) ||
    BigInt(raw.accumulationThreshold) < BigInt(raw.grossLot)
  ) {
    throw new OnboardError(400, 'invalid_accumulation_threshold');
  }
  if (
    !isUint256String(raw.maximumFee) ||
    BigInt(raw.maximumFee) >= BigInt(raw.grossLot)
  ) {
    throw new OnboardError(400, 'invalid_maximum_fee');
  }
  const minimumNet =
    raw.minimumNet === undefined
      ? (BigInt(raw.grossLot) - BigInt(raw.maximumFee)).toString()
      : raw.minimumNet;
  if (
    typeof minimumNet !== 'string' ||
    !isPositiveUint256(minimumNet) ||
    BigInt(minimumNet) > BigInt(raw.grossLot)
  ) {
    throw new OnboardError(400, 'invalid_minimum_net');
  }
  if (BigInt(operatingFloor) + BigInt(raw.grossLot) > maxUint256) {
    throw new OnboardError(400, 'invalid_sweep_bounds');
  }
  if (typeof raw.expiresAt !== 'string' || !isPositiveUint256(raw.expiresAt)) {
    throw new OnboardError(400, 'invalid_expires_at');
  }
  if (
    typeof raw.policyDeadline !== 'string' ||
    !isPositiveUint256(raw.policyDeadline)
  ) {
    throw new OnboardError(400, 'invalid_policy_deadline');
  }
  const rawExpectedRevision =
    raw.expectedRevision === undefined ? undefined : raw.expectedRevision;
  if (
    rawExpectedRevision !== undefined &&
    !isUint256String(rawExpectedRevision)
  ) {
    throw new OnboardError(400, 'invalid_expected_revision');
  }
  if (
    typeof raw.ownerSignature !== 'string' ||
    !/^0x[0-9a-fA-F]{128,130}$/.test(raw.ownerSignature)
  ) {
    throw new OnboardError(400, 'invalid_owner_signature');
  }

  let endpoint: SignedMerchantEndpoint | undefined;
  if (raw.endpoint !== undefined) {
    const ep = raw.endpoint as SignedMerchantEndpoint | null;
    if (
      !ep ||
      typeof ep !== 'object' ||
      !ep.document ||
      typeof ep.signature !== 'string' ||
      !/^0x[0-9a-fA-F]{130}$/.test(ep.signature)
    ) {
      throw new OnboardError(400, 'invalid_endpoint_document');
    }
    endpoint = ep;
  }

  const requestHash = createHash('sha256')
    .update(
      JSON.stringify({
        deploymentId: deployment.deploymentId.toLowerCase(),
        ownerAddress: ownerAddress.toLowerCase(),
        sourceChainId,
        destinationChainId,
        destinationRecipient: destinationRecipient.toLowerCase(),
        operatingFloor,
        accumulationThreshold: raw.accumulationThreshold,
        grossLot: raw.grossLot,
        minimumNet,
        maximumFee: raw.maximumFee,
        expiresAt: raw.expiresAt,
        expectedRevision: rawExpectedRevision ?? null,
        policyDeadline: raw.policyDeadline,
        ownerSignature: raw.ownerSignature.toLowerCase(),
        endpoint: endpoint
          ? {
              message: merchantEndpointMessage(endpoint.document),
              signature: endpoint.signature.toLowerCase(),
            }
          : null,
      }),
    )
    .digest('hex');

  return {
    ownerAddress,
    sourceChainId,
    destinationChainId,
    destinationRecipient,
    operatingFloor,
    accumulationThreshold: raw.accumulationThreshold,
    grossLot: raw.grossLot,
    minimumNet,
    maximumFee: raw.maximumFee,
    expiresAt: raw.expiresAt,
    rawExpectedRevision,
    policyDeadline: raw.policyDeadline,
    ownerSignature: raw.ownerSignature as Hex,
    endpoint,
    requestHash,
  };
}

function buildMandateRule(
  deployment: PooledDeployment,
  input: ParsedOnboardInput,
  sourceVault: Address,
): MandateSourceRule {
  return {
    poolId: deployment.pool.poolId,
    sourceChainId: BigInt(input.sourceChainId),
    sourceVault,
    destinationChainId: BigInt(input.destinationChainId),
    destinationRecipient: input.destinationRecipient,
    operatorRecipient: deployment.operator,
    accumulationThreshold: BigInt(input.accumulationThreshold),
    operatingFloor: BigInt(input.operatingFloor),
    grossLot: BigInt(input.grossLot),
    minimumNet: BigInt(input.minimumNet),
    maximumFee: BigInt(input.maximumFee),
    expiresAt: BigInt(input.expiresAt),
  };
}

async function tryReceipt(
  client: PublicClient,
  hash: Hex,
): Promise<TransactionReceipt | null> {
  return client.getTransactionReceipt({ hash }).catch(() => null);
}

async function waitSuccessReceipt(
  client: PublicClient,
  hash: Hex,
  errorCode: string,
): Promise<TransactionReceipt> {
  const receipt = await client
    .waitForTransactionReceipt({ hash, timeout: 45_000 })
    .catch(() => {
      throw new OnboardError(503, errorCode);
    });
  if (receipt.status !== 'success') {
    throw new OnboardError(502, `${errorCode}_reverted`);
  }
  return receipt;
}

function mountV1Onboard(router: Router, options: V1OnboardOptions) {
  const { deployment, clients } = options;
  const env = options.env ?? process.env;
  const nowSec = options.now ?? (() => Math.floor(Date.now() / 1000));
  const relayerFactory =
    options.createRelayerClient ?? defaultRelayerFactory(clients);

  router.get('/onboard/preview', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const ownerRaw =
      typeof req.query.ownerAddress === 'string' ? req.query.ownerAddress : '';
    const sourceChainId = Number(req.query.sourceChainId);
    const sourceRoute = deployment.routes.find(
      (r) => r.chainId === sourceChainId,
    );
    if (
      !isNonZeroAddress(ownerRaw) ||
      !Number.isInteger(sourceChainId) ||
      !sourceRoute
    ) {
      res.status(400).json({ error: 'invalid_preview_parameters' });
      return;
    }

    const ownerAddress = getAddress(ownerRaw);
    const { merchantId } = derivedPooledMerchant(
      deployment.deploymentId,
      ownerAddress,
    );
    const srcClient = clients.get(sourceChainId);
    const coordClient = clients.get(deployment.coordinator.chainId);
    if (!srcClient || !coordClient) {
      res.status(503).json({ error: 'onboard_rpc_unavailable' });
      return;
    }

    try {
      const [existingVault, predictedVault, revision] = await Promise.all([
        srcClient.readContract({
          abi: pooledAbis.PooledRouter,
          address: sourceRoute.router,
          functionName: 'merchantVault',
          args: [merchantId],
        }),
        srcClient.readContract({
          abi: pooledAbis.PooledRouter,
          address: sourceRoute.router,
          functionName: 'predictMerchantVault',
          args: [ownerAddress],
        }),
        coordClient.readContract({
          abi: pooledAbis.TreasuryMandates,
          address: deployment.coordinator.mandates,
          functionName: 'revision',
          args: [merchantId],
        }),
      ]);

      const vaultExists = !isAddressEqual(existingVault, zeroAddress);
      const sourceVault = vaultExists ? existingVault : predictedVault;
      const typed = setPolicyTypedData({
        chainId: deployment.coordinator.chainId,
        verifyingContract: deployment.coordinator.mandates,
        deploymentId: deployment.deploymentId,
        merchant: merchantId,
        expectedRevision: revision,
        rules: [],
        deadline: 0n,
      });

      res.json({
        deploymentId: deployment.deploymentId,
        merchantId,
        ownerAddress,
        sourceChainId,
        sourceVault,
        vaultExists,
        currentRevision: revision.toString(),
        expectedRevision: revision.toString(),
        poolId: deployment.pool.poolId,
        operatorRecipient: deployment.operator,
        mandatesAddress: deployment.coordinator.mandates,
        coordinatorChainId: deployment.coordinator.chainId,
        eip712Domain: {
          name: typed.domain.name,
          version: typed.domain.version,
          chainId: deployment.coordinator.chainId,
          verifyingContract: typed.domain.verifyingContract,
        },
        types: typed.types,
      });
    } catch {
      res.status(503).json({ error: 'onboard_preview_unavailable' });
    }
  });

  router.post('/onboard', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const serviceOwnerRaw = env.AGENT_SERVICE_OWNER?.trim();
      const lasnaRelayerKey = relayerKeyForChain(
        deployment.coordinator.chainId,
        env,
      );
      if (
        !options.onboardStore ||
        !options.acceptance ||
        !options.facilitatorUrl ||
        !options.dynamicKey ||
        !serviceOwnerRaw ||
        !isNonZeroAddress(serviceOwnerRaw) ||
        !lasnaRelayerKey
      ) {
        throw new OnboardError(503, 'onboard_service_unconfigured');
      }

      const onboardStore = options.onboardStore;
      const acceptance = options.acceptance;
      const facilitatorUrl = options.facilitatorUrl;
      const dynamicKey = options.dynamicKey;
      const serviceMerchant = derivedPooledMerchant(
        deployment.deploymentId,
        getAddress(serviceOwnerRaw),
      );
      const gateway =
        options.gateway ??
        new FacilitatorGateway(
          facilitatorUrl,
          pooledFacilitatorCredential(
            dynamicKey,
            deployment.deploymentId,
            serviceMerchant.merchantId,
          ),
        );

      const input = parseOnboardInput(req.body, deployment);
      const srcRoute = deployment.routes.find(
        (r) => r.chainId === input.sourceChainId,
      )!;
      const srcClient = clients.get(input.sourceChainId);
      const coordClient = clients.get(deployment.coordinator.chainId);
      if (!srcClient || !coordClient) {
        throw new OnboardError(503, 'onboard_rpc_unavailable');
      }

      const merchant = derivedPooledMerchant(
        deployment.deploymentId,
        input.ownerAddress,
      );

      const paymentHeader = req.get('PAYMENT-SIGNATURE');
      let parsedPayload: PaymentPayload | null = null;
      let paymentKey: string | null = null;
      let existingJob = null;

      if (paymentHeader) {
        try {
          if (paymentHeader.length > 24_000) throw new Error();
          parsedPayload = decodePaymentSignatureHeader(paymentHeader);
        } catch {
          throw new OnboardError(400, 'invalid_payment_header');
        }
        const auth = parsedPayload.payload?.authorization as
          | { nonce?: Hex; from?: string; to?: string; value?: string }
          | undefined;
        const sig = parsedPayload.payload?.signature;
        if (
          parsedPayload.x402Version !== 2 ||
          !auth ||
          typeof auth.from !== 'string' ||
          !isAddress(auth.from) ||
          typeof auth.to !== 'string' ||
          !isAddress(auth.to) ||
          auth.value !== ONBOARD_FEE_ATOMIC ||
          !auth.nonce ||
          !isHash(auth.nonce) ||
          typeof sig !== 'string' ||
          !/^0x[0-9a-fA-F]{130}$/.test(sig)
        ) {
          throw new OnboardError(400, 'payment_quote_mismatch');
        }
        paymentKey = [
          parsedPayload.accepted.network,
          parsedPayload.accepted.asset,
          auth.from,
          auth.nonce,
        ]
          .join(':')
          .toLowerCase();
        existingJob = await onboardStore.loadOnboardV1Job(paymentKey);
        if (existingJob) {
          if (
            existingJob.request_hash !== input.requestHash ||
            existingJob.deployment !== deployment.deploymentId ||
            existingJob.payment_signature !== sig
          ) {
            throw new OnboardError(409, 'payment_already_bound');
          }
          if (existingJob.status === 'completed' && existingJob.response_json) {
            if (existingJob.payment_receipt) {
              res.set(
                'PAYMENT-RESPONSE',
                encodePaymentResponseHeader(
                  JSON.parse(existingJob.payment_receipt) as SettleResponse,
                ),
              );
            }
            res.json(JSON.parse(existingJob.response_json));
            return;
          }
        }
      }

      if (!existingJob) {
        const [coordBlock, existingVault, predictedVault, onChainRevision] =
          await Promise.all([
            coordClient.getBlock(),
            srcClient.readContract({
              abi: pooledAbis.PooledRouter,
              address: srcRoute.router,
              functionName: 'merchantVault',
              args: [merchant.merchantId],
            }),
            srcClient.readContract({
              abi: pooledAbis.PooledRouter,
              address: srcRoute.router,
              functionName: 'predictMerchantVault',
              args: [input.ownerAddress],
            }),
            coordClient.readContract({
              abi: pooledAbis.TreasuryMandates,
              address: deployment.coordinator.mandates,
              functionName: 'revision',
              args: [merchant.merchantId],
            }),
          ]);

        const now = BigInt(Math.max(Number(coordBlock.timestamp), nowSec()));
        if (BigInt(input.expiresAt) <= now) {
          throw new OnboardError(400, 'expired_mandate_timestamp');
        }
        if (BigInt(input.policyDeadline) <= now) {
          throw new OnboardError(400, 'expired_policy_deadline');
        }

        const vaultExists = !isAddressEqual(existingVault, zeroAddress);
        if (!vaultExists && !relayerKeyForChain(input.sourceChainId, env)) {
          throw new OnboardError(503, 'onboard_service_unconfigured');
        }
        const sourceVault = vaultExists ? existingVault : predictedVault;
        const currentRevisionStr = onChainRevision.toString();
        if (
          input.rawExpectedRevision !== undefined &&
          input.rawExpectedRevision !== currentRevisionStr
        ) {
          throw new OnboardError(409, 'policy_revision_mismatch');
        }

        const rule = buildMandateRule(deployment, input, sourceVault);
        const typedData = setPolicyTypedData({
          chainId: deployment.coordinator.chainId,
          verifyingContract: deployment.coordinator.mandates,
          deploymentId: deployment.deploymentId,
          merchant: merchant.merchantId,
          expectedRevision: onChainRevision,
          rules: [rule],
          deadline: BigInt(input.policyDeadline),
        });
        const validSig = await verifyTypedData({
          address: input.ownerAddress,
          ...typedData,
          signature: input.ownerSignature,
        }).catch(() => false);
        if (!validSig) {
          throw new OnboardError(400, 'invalid_owner_signature');
        }

        if (input.endpoint) {
          if (!options.endpointStore) {
            throw new OnboardError(503, 'endpoint_store_unavailable');
          }
          try {
            await authorizeMerchantEndpoint(
              deployment,
              merchant,
              input.endpoint,
              now,
            );
          } catch {
            throw new OnboardError(400, 'invalid_endpoint_document');
          }
          const existingEndpoint = await options.endpointStore.load(
            merchant.merchantId,
          );
          if (existingEndpoint) {
            const nextRev = BigInt(input.endpoint.document.revision);
            const prevRev = BigInt(existingEndpoint.document.revision);
            const sameDigest =
              nextRev === prevRev &&
              merchantEndpointMessage(input.endpoint.document) ===
                merchantEndpointMessage(existingEndpoint.document);
            if (nextRev < prevRev || (nextRev === prevRev && !sameDigest)) {
              throw new OnboardError(409, 'endpoint_revision_conflict');
            }
          }
        }

        const serviceRead = await acceptance
          .read(serviceMerchant.merchantId)
          .catch(() => {
            throw new OnboardError(503, 'onboard_fee_route_unavailable');
          });
        const accepts: PaymentRequirements[] = serviceRead.accepts.map(
          (route) => ({
            ...route,
            amount: ONBOARD_FEE_ATOMIC,
            extra: { ...route.extra, endpointId: ONBOARD_ENDPOINT_ID },
          }),
        );
        if (accepts.length === 0) {
          throw new OnboardError(503, 'onboard_fee_route_unavailable');
        }

        if (!parsedPayload || !paymentKey) {
          const resourceUrl =
            options.publicOnboardUrl ??
            new URL(req.originalUrl, `${req.protocol}://${req.get('host')}`)
              .href;
          const challenge = {
            x402Version: 2,
            resource: {
              url: resourceUrl,
              description: 'Tidepool v1 sponsored merchant onboarding',
              mimeType: 'application/json',
            },
            accepts,
          };
          res
            .set('PAYMENT-REQUIRED', encodePaymentRequiredHeader(challenge))
            .status(402)
            .json(challenge);
          return;
        }

        const matchedRequirement = accepts.find((route) =>
          isDeepStrictEqual(parsedPayload.accepted, route),
        );
        const auth = parsedPayload.payload.authorization as { to: string };
        if (
          !matchedRequirement ||
          auth.to.toLowerCase() !== matchedRequirement.payTo.toLowerCase()
        ) {
          throw new OnboardError(400, 'payment_quote_mismatch');
        }

        const verifyRes = await gateway.verify(
          parsedPayload,
          matchedRequirement,
        );
        if (!verifyRes.isValid) {
          const raced = await onboardStore.loadOnboardV1Job(paymentKey);
          if (!raced) {
            throw new OnboardError(402, 'invalid_payment_authorization');
          }
          existingJob = raced;
        } else {
          const { job, conflict } = await onboardStore.createOrGetOnboardV1Job({
            paymentKey,
            deploymentId: deployment.deploymentId,
            requestHash: input.requestHash,
            merchantId: merchant.merchantId,
            ownerAddress: input.ownerAddress,
            sourceChainId: input.sourceChainId,
            destinationChainId: input.destinationChainId,
            paymentSignature: String(parsedPayload.payload.signature),
            paymentRequirements: JSON.stringify(matchedRequirement),
            sourceVault,
          });
          if (conflict) {
            throw new OnboardError(409, 'payment_already_bound');
          }
          existingJob = job;
        }
      }

      const activeKey = paymentKey!;
      const activeJob = existingJob!;
      if (
        activeJob.request_hash !== input.requestHash ||
        activeJob.deployment !== deployment.deploymentId ||
        activeJob.payment_signature !== String(parsedPayload!.payload.signature)
      ) {
        throw new OnboardError(409, 'payment_already_bound');
      }

      const matchedRequirement = JSON.parse(
        activeJob.payment_requirements,
      ) as PaymentRequirements;
      if (!isDeepStrictEqual(parsedPayload!.accepted, matchedRequirement)) {
        throw new OnboardError(400, 'payment_quote_mismatch');
      }

      let receipt = activeJob.payment_receipt
        ? (JSON.parse(activeJob.payment_receipt) as SettleResponse)
        : null;
      if (!receipt) {
        const status = await gateway.lookup(parsedPayload!, matchedRequirement);
        receipt =
          status.result ??
          (await gateway.settle(parsedPayload!, matchedRequirement));
        if (
          !receipt?.success ||
          receipt.network !== matchedRequirement.network ||
          !isHash(receipt.transaction)
        ) {
          throw new OnboardError(
            409,
            'payment_unconfirmed_retry_identical_authorization',
          );
        }
        await onboardStore.updateOnboardV1Job(activeKey, {
          payment_receipt: JSON.stringify(receipt),
          status: 'payment_settled',
          last_error: null,
        });
      }

      let sourceVault = getAddress(activeJob.source_vault);
      let vaultTxHash = activeJob.vault_tx_hash as Hex | null;
      let vaultAlreadyExisted = activeJob.vault_already_existed;
      let policyTxHash = activeJob.policy_tx_hash as Hex | null;
      let policyRevision = activeJob.policy_revision;
      let endpointPublished = activeJob.endpoint_published;

      try {
        if (!activeJob.vault_confirmed) {
          const existingOnChain = await srcClient.readContract({
            abi: pooledAbis.PooledRouter,
            address: srcRoute.router,
            functionName: 'merchantVault',
            args: [merchant.merchantId],
          });
          if (!isAddressEqual(existingOnChain, zeroAddress)) {
            sourceVault = existingOnChain;
            vaultAlreadyExisted = vaultTxHash ? false : true;
            await onboardStore.updateOnboardV1Job(activeKey, {
              source_vault: sourceVault,
              vault_already_existed: vaultAlreadyExisted,
              vault_confirmed: true,
              status: 'vault_confirmed',
              last_error: null,
            });
          } else {
            let confirmed = false;
            if (vaultTxHash) {
              const prior = await tryReceipt(srcClient, vaultTxHash);
              if (prior?.status === 'success') {
                confirmed = true;
              } else if (!prior) {
                try {
                  await waitSuccessReceipt(
                    srcClient,
                    vaultTxHash,
                    'vault_tx_pending',
                  );
                  confirmed = true;
                } catch (err) {
                  if (err instanceof OnboardError && err.status === 503) {
                    throw err;
                  }
                }
              }
            }
            if (!confirmed) {
              const srcKey = relayerKeyForChain(input.sourceChainId, env);
              if (!srcKey) {
                throw new OnboardError(503, 'onboard_service_unconfigured');
              }
              const srcRelayer = relayerFactory(input.sourceChainId, srcKey);
              let submittedHash: Hex | null = null;
              await onboardStore.withRelayerLock(
                input.sourceChainId,
                srcRelayer.address,
                async () => {
                  const recheck = await srcClient.readContract({
                    abi: pooledAbis.PooledRouter,
                    address: srcRoute.router,
                    functionName: 'merchantVault',
                    args: [merchant.merchantId],
                  });
                  if (!isAddressEqual(recheck, zeroAddress)) {
                    sourceVault = recheck;
                    vaultAlreadyExisted = true;
                    return;
                  }
                  submittedHash = await srcRelayer.writeContract({
                    address: srcRoute.router,
                    abi: pooledAbis.PooledRouter,
                    functionName: 'createMerchantVaultFor',
                    args: [input.ownerAddress],
                  });
                  vaultTxHash = submittedHash;
                  vaultAlreadyExisted = false;
                  await onboardStore.updateOnboardV1Job(activeKey, {
                    vault_tx_hash: submittedHash,
                    vault_already_existed: false,
                    status: 'vault_submitted',
                    last_error: null,
                  });
                },
              );
              if (submittedHash) {
                await waitSuccessReceipt(
                  srcClient,
                  submittedHash,
                  'vault_confirmation_timeout',
                );
              }
            }
            const verifiedVault = await srcClient.readContract({
              abi: pooledAbis.PooledRouter,
              address: srcRoute.router,
              functionName: 'merchantVault',
              args: [merchant.merchantId],
            });
            if (!isAddressEqual(verifiedVault, zeroAddress)) {
              sourceVault = verifiedVault;
            }
            await onboardStore.updateOnboardV1Job(activeKey, {
              source_vault: sourceVault,
              vault_already_existed: vaultAlreadyExisted,
              vault_confirmed: true,
              status: 'vault_confirmed',
              last_error: null,
            });
          }
        }

        const lasnaRelayer = relayerFactory(
          deployment.coordinator.chainId,
          lasnaRelayerKey,
        );

        if (!activeJob.policy_confirmed) {
          let confirmedPolicy = false;
          if (policyTxHash) {
            const prior = await tryReceipt(coordClient, policyTxHash);
            const settledReceipt =
              prior?.status === 'success'
                ? prior
                : !prior
                  ? await waitSuccessReceipt(
                      coordClient,
                      policyTxHash,
                      'policy_tx_pending',
                    )
                  : null;
            if (settledReceipt) {
              policyRevision = await extractPolicyRevision(
                settledReceipt,
                merchant.merchantId,
                coordClient,
                deployment.coordinator.mandates,
              );
              confirmedPolicy = true;
            }
          }

          if (!confirmedPolicy) {
            let submittedPolicyHash: Hex | null = null;
            let expectedRev = 0n;
            await onboardStore.withRelayerLock(
              deployment.coordinator.chainId,
              lasnaRelayer.address,
              async () => {
                expectedRev = await coordClient.readContract({
                  abi: pooledAbis.TreasuryMandates,
                  address: deployment.coordinator.mandates,
                  functionName: 'revision',
                  args: [merchant.merchantId],
                });
                if (
                  input.rawExpectedRevision !== undefined &&
                  expectedRev.toString() !== input.rawExpectedRevision
                ) {
                  throw new OnboardError(409, 'policy_revision_mismatch');
                }
                const rule = buildMandateRule(deployment, input, sourceVault);
                const callArgs = [
                  merchant.merchantId,
                  expectedRev,
                  [rule],
                  BigInt(input.policyDeadline),
                  input.ownerSignature,
                ] as const;
                let gas: bigint | undefined;
                try {
                  const estimated = await coordClient.estimateContractGas({
                    address: deployment.coordinator.mandates,
                    abi: pooledAbis.TreasuryMandates,
                    functionName: 'setPolicyBySig',
                    args: callArgs,
                    account: lasnaRelayer.address,
                  });
                  const padded = (estimated * 135n) / 100n;
                  gas =
                    deployment.coordinator.automator &&
                    padded < MIN_AUTOMATOR_POLICY_GAS
                      ? MIN_AUTOMATOR_POLICY_GAS
                      : padded;
                } catch {
                  gas = deployment.coordinator.automator
                    ? MIN_AUTOMATOR_POLICY_GAS
                    : undefined;
                }
                submittedPolicyHash = await lasnaRelayer.writeContract({
                  address: deployment.coordinator.mandates,
                  abi: pooledAbis.TreasuryMandates,
                  functionName: 'setPolicyBySig',
                  args: callArgs,
                  ...(gas ? { gas } : {}),
                });
                policyTxHash = submittedPolicyHash;
                await onboardStore.updateOnboardV1Job(activeKey, {
                  policy_tx_hash: submittedPolicyHash,
                  status: 'policy_submitted',
                  last_error: null,
                });
              },
            );
            const policyReceipt = await waitSuccessReceipt(
              coordClient,
              submittedPolicyHash!,
              'policy_confirmation_timeout',
            );
            const event = parseEventLogs({
              abi: pooledAbis.TreasuryMandates,
              eventName: 'PolicyUpdated',
              logs: policyReceipt.logs,
            }).find((e) => e.args.merchantId === merchant.merchantId);
            policyRevision =
              event?.args.revision.toString() ?? (expectedRev + 1n).toString();
            await onboardStore.updateOnboardV1Job(activeKey, {
              policy_revision: policyRevision,
              policy_confirmed: true,
              status: 'policy_confirmed',
              last_error: null,
            });
          } else {
            await onboardStore.updateOnboardV1Job(activeKey, {
              policy_revision: policyRevision,
              policy_confirmed: true,
              status: 'policy_confirmed',
              last_error: null,
            });
          }
        }

        if (deployment.coordinator.automator) {
          try {
            const boundVault = await coordClient.readContract({
              abi: pooledAbis.PooledCoordinator,
              address: deployment.coordinator.address,
              functionName: 'merchantVaults',
              args: [merchant.merchantId, BigInt(input.sourceChainId)],
            });
            if (isAddressEqual(boundVault, zeroAddress)) {
              await onboardStore.withRelayerLock(
                deployment.coordinator.chainId,
                lasnaRelayer.address,
                async () => {
                  const syncHash = await lasnaRelayer.writeContract({
                    address: deployment.coordinator.automator!,
                    abi: pooledAbis.SweepAutomator,
                    functionName: 'syncMerchant',
                    args: [merchant.merchantId],
                  });
                  await coordClient
                    .waitForTransactionReceipt({
                      hash: syncHash,
                      timeout: 20_000,
                    })
                    .catch(() => null);
                },
              );
            }
          } catch {
            // Best-effort enrollment sync; Reactive MerchantVaultCreated callback handles late discovery.
          }
        }

        if (input.endpoint && !endpointPublished) {
          if (!options.endpointStore) {
            throw new OnboardError(503, 'endpoint_store_unavailable');
          }
          try {
            await acceptance.configuration(merchant.merchantId, input.endpoint);
          } catch {
            throw new OnboardError(400, 'endpoint_authorization_failed');
          }
          const saved = await options.endpointStore.save(
            merchant.merchantId,
            input.endpoint,
          );
          if (saved.status === 409) {
            throw new OnboardError(409, 'endpoint_revision_conflict');
          }
          endpointPublished = true;
          await onboardStore.updateOnboardV1Job(activeKey, {
            endpoint_published: true,
          });
        }
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : 'onboard_execution_failed';
        await onboardStore
          .updateOnboardV1Job(activeKey, { last_error: msg })
          .catch(() => {});
        throw error;
      }

      const facilitatorToken = dynamicKey
        ? pooledFacilitatorCredential(
            dynamicKey,
            deployment.deploymentId,
            merchant.merchantId,
          )
        : null;

      const x402AcceptsTemplate = {
        scheme: 'exact' as const,
        network: `eip155:${input.sourceChainId}`,
        asset: srcRoute.token,
        payTo: sourceVault,
        maxTimeoutSeconds: 300,
        extra: {
          name: deployment.release === 'local-v02-001' ? 'USD Coin' : 'USDC',
          version: '2',
          deploymentId: deployment.deploymentId,
          merchantId: merchant.merchantId,
          endpointId: input.endpoint?.document.endpointId ?? 'report',
          ...(input.endpoint?.document.revision
            ? { revision: input.endpoint.document.revision }
            : {}),
        },
      };

      const envLines = [
        `MERCHANT_ID=${merchant.merchantId}`,
        `SOURCE_VAULT=${sourceVault}`,
        `FACILITATOR_URL=${facilitatorUrl}`,
        ...(facilitatorToken ? [`FACILITATOR_TOKEN=${facilitatorToken}`] : []),
      ];

      const responseBody = {
        merchantId: merchant.merchantId,
        ownerAddress: input.ownerAddress,
        sourceChainId: input.sourceChainId,
        destinationChainId: input.destinationChainId,
        destinationRecipient: input.destinationRecipient,
        sourceVault,
        vaultTxHash,
        vaultAlreadyExisted,
        policyTxHash,
        policyRevision,
        endpointPublished,
        paymentReceipt: receipt,
        facilitatorUrl,
        facilitatorToken,
        x402AcceptsTemplate,
        envSnippet: envLines.join('\n'),
      };

      await onboardStore.updateOnboardV1Job(activeKey, {
        response_json: JSON.stringify(responseBody),
        status: 'completed',
        last_error: null,
      });

      res
        .set('PAYMENT-RESPONSE', encodePaymentResponseHeader(receipt))
        .json(responseBody);
    } catch (error) {
      if (error instanceof OnboardError) {
        res.status(error.status).json({ error: error.message });
      } else {
        res.status(503).json({ error: 'onboard_service_unavailable' });
      }
    }
  });
}

async function extractPolicyRevision(
  receipt: TransactionReceipt,
  merchantId: Hex,
  coordClient: PublicClient,
  mandates: Address,
): Promise<string> {
  const event = parseEventLogs({
    abi: pooledAbis.TreasuryMandates,
    eventName: 'PolicyUpdated',
    logs: receipt.logs,
  }).find((e) => e.args.merchantId === merchantId);
  if (event) return event.args.revision.toString();
  const rev = await coordClient.readContract({
    abi: pooledAbis.TreasuryMandates,
    address: mandates,
    functionName: 'revision',
    args: [merchantId],
  });
  return rev.toString();
}

export function mountV1Api(
  app: Express,
  options: V1ManifestOptions & V1OnboardOptions,
) {
  const { router, manifestHandler } = createV1Router(options);
  mountV1Onboard(router, options);
  app.use('/api/v1', router);
  app.get('/api/deployments/current', manifestHandler);
}
