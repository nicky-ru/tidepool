import type { Express } from 'express';
import {
  derivedPooledMerchant,
  pooledAbis,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { getAddress, zeroAddress, type PublicClient } from 'viem';

export function mountAgentDiscovery(
  app: Express,
  deployment: PooledDeployment,
  clients: ReadonlyMap<number, PublicClient>,
) {
  app.get('/agent', async (_req, res) => {
    const owner = process.env.AGENT_SERVICE_OWNER;
    const route = deployment.routes.find(
      (r) =>
        r.chainId === (deployment.release === 'local-v02-001' ? 31337 : 84532),
    );
    if (!owner || !route)
      return void res.status(503).json({ error: 'setup_service_unconfigured' });
    try {
      const merchant = derivedPooledMerchant(
        deployment.deploymentId,
        getAddress(owner),
      );
      const payTo = await clients.get(route.chainId)!.readContract({
        address: route.router,
        abi: pooledAbis.PooledRouter,
        functionName: 'merchantVault',
        args: [merchant.merchantId],
      });
      if (payTo === zeroAddress) throw new Error('Missing service vault');
      res.json({
        name: 'Tidepool Treasury Setup',
        deployment: './agent/deployment',
        openapi: './agent/openapi.json',
        preview: './treasury-setups/preview',
        checkout: './treasury-setups',
        wallet: 'EOA',
        fee: {
          amount: '10000',
          chainId: route.chainId,
          asset: route.token,
          payTo,
        },
      });
    } catch {
      res.status(503).json({ error: 'setup_service_unavailable' });
    }
  });
  app.get('/agent/deployment', (_req, res) => {
    const {
      release,
      deploymentId,
      protocolVersion,
      operator,
      pool,
      coordinator,
      merchants,
      providers,
      correctiveParticipant,
      routes,
    } = deployment;
    const participant = ({
      merchantId,
      participantId,
      owner,
    }: PooledDeployment['merchants'][number]) => ({
      merchantId,
      participantId,
      owner,
    });
    res.json({
      release,
      deploymentId,
      protocolVersion,
      operator,
      pool: { poolId: pool.poolId, shareRegister: pool.shareRegister },
      coordinator: {
        chainId: coordinator.chainId,
        address: coordinator.address,
        ...(coordinator.automator ? { automator: coordinator.automator } : {}),
        mandates: coordinator.mandates,
        system: coordinator.system,
        startBlock: coordinator.startBlock,
      },
      merchants: merchants.map(participant),
      providers,
      correctiveParticipant: {
        participantId: correctiveParticipant.participantId,
        owner: correctiveParticipant.owner,
      },
      routes: routes.map(
        ({
          chainId,
          startBlock,
          token,
          decimals,
          router,
          callbackProxy,
          poolVault,
          correctiveVault,
          merchantVaults,
        }) => ({
          chainId,
          startBlock,
          token,
          decimals,
          router,
          callbackProxy,
          poolVault,
          correctiveVault,
          merchantVaults: merchantVaults.map(({ merchantId, vault }) => ({
            merchantId,
            vault,
          })),
        }),
      ),
    });
  });
  app.get('/agent/openapi.json', (_req, res) => res.json(agentSpecification));
}

const amount = {
  type: 'string',
  pattern: '^(0|[1-9][0-9]*)$',
  description: 'Atomic units, six decimals for USDC',
};
const preview = {
  type: 'object',
  required: ['owner', 'floor', 'trigger', 'lot', 'maximumFee', 'validityHours'],
  properties: {
    owner: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
    floor: amount,
    trigger: amount,
    lot: amount,
    maximumFee: amount,
    validityHours: { type: 'integer', minimum: 1, maximum: 72 },
    sourceChainId: { type: 'integer' },
    destinationChainId: { type: 'integer' },
    destinationRecipient: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
    deposit: {
      type: 'object',
      required: ['chainId', 'amount', 'minimumShares'],
      properties: {
        chainId: { type: 'integer' },
        amount,
        minimumShares: amount,
      },
    },
  },
};
const id = {
  in: 'path',
  name: 'id',
  required: true,
  schema: { type: 'string' },
};
const hash = { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' };
const signature = { type: 'string', pattern: '^0x[0-9a-fA-F]{130}$' };
function body(schema: object) {
  return { required: true, content: { 'application/json': { schema } } };
}
const address = preview.properties.owner;
const textField = { type: 'string' };
const objectField = { type: 'object' };
function response(description: string, properties: Record<string, object>) {
  return {
    description,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: Object.keys(properties),
          properties,
        },
      },
    },
  };
}
const action = {
  oneOf: [
    {
      type: 'object',
      required: ['kind', 'step', 'chainId', 'to', 'data', 'value'],
      properties: {
        kind: { const: 'transaction' },
        step: { enum: ['vault', 'policy', 'approve', 'deposit'] },
        chainId: { type: 'integer' },
        to: address,
        data: { type: 'string', pattern: '^0x[0-9a-fA-F]*$' },
        value: { const: '0' },
      },
    },
    {
      type: 'object',
      required: ['kind', 'step', 'message'],
      properties: {
        kind: { const: 'signature' },
        step: { enum: ['preferences', 'endpoint'] },
        message: textField,
      },
    },
    {
      type: 'object',
      required: ['kind'],
      properties: { kind: { const: 'complete' } },
    },
  ],
};
const quoteSchema = {
  type: 'object',
  required: ['id', 'salt', 'deploymentId', 'request', 'expiresAt', 'fee'],
  properties: {
    id: hash,
    salt: hash,
    deploymentId: hash,
    request: preview,
    expiresAt: { type: 'integer' },
    fee: objectField,
  },
};
const jobResponse = response(
  'Verified progress, next signing action, and observed settlement or liquidity status',
  {
    jobId: hash,
    quote: quoteSchema,
    plan: objectField,
    action,
    status: objectField,
  },
);
const jobAuth = [{ jobCredential: [] }];
const agentSpecification = {
  openapi: '3.1.0',
  info: { title: 'Tidepool Treasury Setup', version: '1.0.0' },
  servers: [{ url: '/api/v02' }],
  components: {
    securitySchemes: { jobCredential: { type: 'http', scheme: 'bearer' } },
  },
  paths: {
    '/agent': {
      get: { responses: { 200: { description: 'Entry points and fee' } } },
    },
    '/agent/deployment': {
      get: { responses: { 200: { description: 'Public contract manifest' } } },
    },
    '/treasury-setups/preview': {
      post: {
        description:
          'Returns {quote,plan}. Verify quote.id as Keccak-256 of the UTF-8 compact JSON array ["Tidepool setup quote v1", quote.salt, quote.deploymentId, quote.request, quote.expiresAt, quote.fee, plan]. Recursively sort object keys lexicographically before serialization; preserve array order. expiresAt is Unix seconds.',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: preview } },
        },
        responses: {
          200: response('Immutable quote and wallet actions', {
            quote: quoteSchema,
            plan: objectField,
          }),
        },
      },
    },
    '/treasury-setups': {
      post: {
        parameters: [
          {
            name: 'PAYMENT-SIGNATURE',
            in: 'header',
            schema: { type: 'string' },
            description: 'Base64 x402 v2 payment payload on paid retry',
          },
        ],
        requestBody: body({
          type: 'object',
          required: ['quoteId'],
          properties: {
            quoteId: hash,
            orderSignature: {
              ...signature,
              description:
                'EOA personal signature of the checkout order, required on paid retry',
            },
          },
        }),
        description:
          'Use the quote ID from preview. Sign the compact JSON array ["Tidepool setup checkout v1", lowercase quote ID, payment network, lowercase asset address, lowercase EIP-3009 nonce] with the paying wallet.',
        responses: {
          402: { description: 'x402 payment challenge' },
          200: response('Settled setup job', {
            jobId: hash,
            accessToken: textField,
            receipt: objectField,
          }),
        },
      },
    },
    '/treasury-setups/{id}': {
      get: {
        parameters: [id],
        security: jobAuth,
        responses: {
          200: jobResponse,
        },
      },
    },
    '/treasury-setups/{id}/steps/{stepId}': {
      post: {
        parameters: [id, { ...id, name: 'stepId' }],
        requestBody: body({
          oneOf: [
            { type: 'object', required: ['hash'], properties: { hash } },
            {
              type: 'object',
              required: ['signature'],
              properties: { signature },
            },
          ],
        }),
        security: jobAuth,
        responses: {
          200: jobResponse,
        },
      },
    },
  },
};
