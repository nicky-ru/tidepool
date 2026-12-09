import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { afterEach, expect, test } from 'vitest';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  PooledAcceptance,
  pooledAbis,
  setPolicyTypedData,
  type PooledDeployment,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  domainSeparator,
  encodeEventTopics,
  encodeAbiParameters,
  getAddress,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SqliteAgentSetupStore } from './agent-store.js';
import {
  PostgresMerchantStore,
  type PgClientLike,
  type PgPoolLike,
} from './pg-store.js';
import { FileEndpointStore } from './pooled-endpoints.js';
import { mountV1Api, type RelayerWalletClient } from './v1-onboard.js';

const addr = (n: number) => toHex(n, { size: 20 });
const hash = (n: number) => toHex(n, { size: 32 });

const serviceAccount = privateKeyToAccount(hash(101));
const ownerAccount = privateKeyToAccount(hash(102));
const otherAccount = privateKeyToAccount(hash(103));
const relayerKey = hash(104);
const relayerAccount = privateKeyToAccount(relayerKey);

const baseChainId = 84532;
const uniChainId = 1301;
const lasnaChainId = 5318007;

const deployment: PooledDeployment = {
  protocolVersion: '0.2',
  release: 'pooled-testnet-004',
  deploymentId: hash(5),
  operator: addr(8),
  coordinator: {
    chainId: lasnaChainId,
    address: addr(9),
    automator: addr(11),
    mandates: addr(10),
    system: addr(7),
    startBlock: '0',
  },
  pool: { poolId: hash(12), shareRegister: addr(13) },
  merchants: [],
  providers: [],
  correctiveParticipant: { participantId: hash(20), owner: addr(21) },
  routes: [
    {
      chainId: baseChainId,
      startBlock: '0',
      token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      decimals: 6,
      router: addr(3),
      callbackProxy: addr(30),
      poolVault: addr(5),
      correctiveVault: addr(40),
      merchantVaults: [],
    },
    {
      chainId: uniChainId,
      startBlock: '0',
      token: '0x31d0220469e10c4E71834a79b1f276d740d3768F',
      decimals: 6,
      router: addr(4),
      callbackProxy: addr(31),
      poolVault: addr(6),
      correctiveVault: addr(41),
      merchantVaults: [],
    },
  ],
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0)) await done();
});

function memoryPgPool(db: DatabaseSync): PgPoolLike {
  let queue = Promise.resolve();
  const runSql = async <T = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<{ rows: T[]; rowCount: number | null }> => {
    const stmtText = sql
      .replace(/::text/g, '')
      .replace(/\s+FOR UPDATE\b/gi, '')
      .replace(/\$\d+/g, '?')
      .trim();
    if (/^SELECT pg_advisory_(un)?lock/i.test(stmtText)) {
      return { rows: [], rowCount: 1 };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK|CREATE TABLE)/i.test(stmtText)) {
      db.exec(stmtText);
      return { rows: [], rowCount: 0 };
    }
    try {
      const prepared = db.prepare(stmtText);
      const bound = values.map((v) =>
        typeof v === 'boolean' ? (v ? 1 : 0) : v,
      ) as (string | number | bigint | null)[];
      if (/^SELECT\b/i.test(stmtText)) {
        const rows = prepared.all(...bound) as unknown as T[];
        return { rows, rowCount: rows.length };
      }
      const res = prepared.run(...bound);
      return { rows: [], rowCount: Number(res.changes) };
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint')) {
        throw Object.assign(new Error(err.message), { code: '23505' });
      }
      throw err;
    }
  };
  return {
    query: runSql,
    connect: async (): Promise<PgClientLike> => {
      let unlock!: () => void;
      const wait = queue;
      queue = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await wait;
      return { query: runSql, release: unlock };
    },
  };
}

function createV1Fixture(backend: 'sqlite' | 'postgres' = 'sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'r402-v1-test-'));
  const db = new DatabaseSync(':memory:');
  const endpointStore = new FileEndpointStore(dir);
  const pgStore =
    backend === 'postgres' ? new PostgresMerchantStore(memoryPgPool(db)) : null;
  const onboardStore = pgStore ?? new SqliteAgentSetupStore(db);

  const serviceMerchant = derivedPooledMerchant(
    deployment.deploymentId,
    serviceAccount.address,
  );
  const ownerMerchant = derivedPooledMerchant(
    deployment.deploymentId,
    ownerAccount.address,
  );
  const serviceVaults = new Map<number, Address>([
    [baseChainId, addr(70)],
    [uniChainId, addr(71)],
  ]);
  const ownerPredictedVaults = new Map<number, Address>([
    [baseChainId, addr(80)],
    [uniChainId, addr(81)],
  ]);
  const ownerDeployedVaults = new Map<number, Address>();
  const coordinatorBoundVaults = new Map<number, Address>();
  const getCodeLookups: string[] = [];

  const now = BigInt(Math.floor(Date.now() / 1000));
  const state = {
    paused: false,
    gated: false,
    activeMatch: zeroHash as Hex,
    coordTimestamp: now,
    revision: 0n,
    pools: new Map<
      number,
      {
        free: bigint;
        observedFree: bigint;
        observedAt: bigint;
        floor: bigint;
        dir: number;
      }
    >([
      [
        baseChainId,
        {
          free: 100_000_000n,
          observedFree: 95_000_000n,
          observedAt: now - 10n,
          floor: 5_000_000n,
          dir: 1,
        },
      ],
      [
        uniChainId,
        {
          free: 60_000_000n,
          observedFree: 62_000_000n,
          observedAt: now - 10n,
          floor: 5_000_000n,
          dir: 0,
        },
      ],
    ]),
    txLogs: new Map<Hex, { status: 'success' | 'reverted'; logs: object[] }>(),
    policyGas: [] as Array<bigint | undefined>,
    relayerCalls: [] as Array<{ chainId: number; functionName: string }>,
    failNextPolicyTx: false,
    failNextPolicyWait: false,
  };

  const clients = new Map<number, PublicClient>();
  for (const chainId of [baseChainId, uniChainId, lasnaChainId]) {
    const route = deployment.routes.find((r) => r.chainId === chainId);
    const client = {
      getChainId: async () => chainId,
      getBlock: async () => ({
        number: 100n,
        timestamp: state.coordTimestamp,
        hash: hash(90 + (chainId % 10)),
      }),
      getCode: async ({ address }: { address: string }) => {
        getCodeLookups.push(address.toLowerCase());
        return undefined;
      },
      estimateContractGas: async () => 900_000n,
      getTransactionReceipt: async ({ hash: txHash }: { hash: Hex }) => {
        const rec = state.txLogs.get(txHash);
        if (!rec) throw new Error('Receipt not found');
        return {
          status: rec.status,
          blockNumber: 101n,
          blockHash: hash(91),
          logs: rec.logs,
        };
      },
      waitForTransactionReceipt: async ({ hash: txHash }: { hash: Hex }) => {
        if (state.failNextPolicyWait && txHash.startsWith('0xbb')) {
          state.failNextPolicyWait = false;
          throw new Error('Timeout waiting for policy receipt');
        }
        const rec = state.txLogs.get(txHash);
        if (!rec) throw new Error('Timeout');
        return {
          status: rec.status,
          blockNumber: 101n,
          blockHash: hash(91),
          logs: rec.logs,
        };
      },
      readContract: async ({
        address,
        functionName,
        args,
      }: {
        address: Address;
        functionName: string;
        args?: readonly unknown[];
      }) => {
        const target = address.toLowerCase();
        if (route) {
          if (functionName === 'deploymentId') return deployment.deploymentId;
          if (functionName === 'token') return route.token;
          if (functionName === 'coordinator')
            return deployment.coordinator.address;
          if (functionName === 'coordinatorChainId')
            return BigInt(lasnaChainId);
          if (functionName === 'name') return 'USDC';
          if (functionName === 'decimals') return 6;
          if (functionName === 'DOMAIN_SEPARATOR') {
            return domainSeparator({
              domain: {
                name: 'USDC',
                version: '2',
                chainId,
                verifyingContract: route.token,
              },
            });
          }
          if (functionName === 'merchantVault') {
            const mId = String(args?.[0]).toLowerCase();
            if (mId === serviceMerchant.merchantId.toLowerCase()) {
              return serviceVaults.get(chainId) ?? zeroAddress;
            }
            if (mId === ownerMerchant.merchantId.toLowerCase()) {
              return ownerDeployedVaults.get(chainId) ?? zeroAddress;
            }
            return zeroAddress;
          }
          if (functionName === 'predictMerchantVault') {
            const owner = String(args?.[0]).toLowerCase();
            if (owner === ownerAccount.address.toLowerCase()) {
              return ownerPredictedVaults.get(chainId)!;
            }
            return addr(89);
          }
          if (functionName === 'canonicalMerchant') {
            const v = String(args?.[0]).toLowerCase();
            if (v === serviceVaults.get(chainId)?.toLowerCase()) {
              return serviceMerchant.merchantId;
            }
            if (v === ownerDeployedVaults.get(chainId)?.toLowerCase()) {
              return ownerMerchant.merchantId;
            }
            return zeroHash;
          }
          if (functionName === 'owner') {
            return target === serviceVaults.get(chainId)?.toLowerCase()
              ? serviceAccount.address
              : ownerAccount.address;
          }
          if (functionName === 'router') return route.router;
          const pool = state.pools.get(chainId)!;
          switch (functionName) {
            case 'cash':
              return pool.free + 1_000_000n;
            case 'accountedCash':
              return pool.free + 500_000n;
            case 'freeBalance':
              return pool.free;
            case 'payoutReserved':
              return 100_000n;
            case 'pendingDeposits':
              return 200_000n;
            case 'provisionalSource':
              return 0n;
            case 'exitClaims':
              return 0n;
            case 'operatorFeesPayable':
              return 50_000n;
            case 'poolFeesEarned':
              return 150_000n;
            case 'epoch':
              return 2n;
            case 'appliedEpoch':
              return 1n;
          }
        }
        // Coordinator / Mandates / ShareRegister / Automator on Lasna
        switch (functionName) {
          case 'paused':
            return state.paused;
          case 'activeMatch':
            return state.activeMatch;
          case 'gated':
            return state.gated;
          case 'observation': {
            const cId = Number(args?.[0]);
            const p = state.pools.get(cId)!;
            return [
              true,
              p.observedFree + 500_000n,
              p.observedFree,
              3n,
              50n,
              1n,
            ];
          }
          case 'pricing':
            return [
              75_000_000n,
              90_000_000n,
              100_000_000n,
              110_000_000n,
              125_000_000n,
              12n,
              65n,
              10n,
              20n,
              15n,
              120n,
              45n,
              60n,
            ];
          case 'poolDirection':
            return state.pools.get(Number(args?.[0]))!.dir;
          case 'poolObservedAt':
            return state.pools.get(Number(args?.[0]))!.observedAt;
          case 'destinationFloors':
            return state.pools.get(Number(args?.[0]))!.floor;
          case 'directionFor': {
            const free = args?.[0] as bigint;
            if (free <= 75_000_000n) return 0;
            if (free >= 125_000_000n) return 2;
            return 1;
          }
          case 'feeAmounts': {
            const gross = args?.[0] as bigint;
            const sDir = Number(args?.[1]);
            const dDir = Number(args?.[2]);
            const p = (d: number) => (d === 0 ? 1n : d === 2 ? -1n : 0n);
            const raw = 30n + (p(dDir) - p(sDir)) * 15n;
            const bps = raw < 12n ? 12n : raw > 65n ? 65n : raw;
            const total = (gross * bps + 9_999n) / 10_000n;
            const opFee = (gross * 10n + 9_999n) / 10_000n;
            return [opFee, total - opFee, gross - total, bps];
          }
          case 'revision':
            return state.revision;
          case 'merchantVaults':
            return coordinatorBoundVaults.get(Number(args?.[1])) ?? zeroAddress;
        }
        throw Error(`Unexpected contract read ${functionName}`);
      },
    } as unknown as PublicClient;
    clients.set(chainId, client);
  }

  let charges = 0;
  const settledMap = new Map<string, SettleResponse>();
  const acceptance = new PooledAcceptance(
    deployment,
    clients,
    async (merchantId) => {
      const rec = await endpointStore.load(merchantId);
      if (!rec) {
        throw Object.assign(new Error('Missing endpoint'), { code: 'ENOENT' });
      }
      return rec;
    },
    () => {},
  );

  let txSeq = 1;
  const createRelayerClient = (chainId: number): RelayerWalletClient => ({
    address: relayerAccount.address,
    writeContract: async ({ functionName, args, gas }) => {
      state.relayerCalls.push({ chainId, functionName });
      if (functionName === 'createMerchantVaultFor') {
        const predicted = ownerPredictedVaults.get(chainId)!;
        ownerDeployedVaults.set(chainId, predicted);
        const txHash = ('0xaa' + String(txSeq++).padStart(62, '0')) as Hex;
        state.txLogs.set(txHash, { status: 'success', logs: [] });
        return txHash;
      }
      if (functionName === 'setPolicyBySig') {
        state.policyGas.push(gas);
        if (state.failNextPolicyTx) {
          state.failNextPolicyTx = false;
          throw new Error('Lasna relayer RPC error');
        }
        state.revision += 1n;
        const rev = state.revision;
        const txHash = ('0xbb' + String(txSeq++).padStart(62, '0')) as Hex;
        const topics = encodeEventTopics({
          abi: pooledAbis.TreasuryMandates,
          eventName: 'PolicyUpdated',
          args: { merchantId: args?.[0] as Hex, revision: rev },
        });
        const data = encodeAbiParameters(
          [
            {
              type: 'tuple[]',
              components: (
                pooledAbis.TreasuryMandates.find(
                  (x) => x.type === 'event' && x.name === 'PolicyUpdated',
                )!.inputs[2] as {
                  components: readonly { name: string; type: string }[];
                }
              ).components,
            },
          ],
          [args?.[2] as never],
        );
        state.txLogs.set(txHash, {
          status: 'success',
          logs: [
            {
              address: deployment.coordinator.mandates,
              topics,
              data,
            },
          ],
        });
        return txHash;
      }
      if (functionName === 'syncMerchant') {
        coordinatorBoundVaults.set(
          baseChainId,
          ownerDeployedVaults.get(baseChainId) ?? zeroAddress,
        );
        coordinatorBoundVaults.set(
          uniChainId,
          ownerDeployedVaults.get(uniChainId) ?? zeroAddress,
        );
        const txHash = ('0xcc' + String(txSeq++).padStart(62, '0')) as Hex;
        state.txLogs.set(txHash, { status: 'success', logs: [] });
        return txHash;
      }
      throw Error('Unexpected relayer call ' + functionName);
    },
  });

  const env = {
    AGENT_SERVICE_OWNER: serviceAccount.address,
    ONBOARD_RELAYER_PRIVATE_KEY: relayerKey,
  };
  const dynamicKey = 'test-permissionless-secret-at-least-24-chars';
  const app = express();
  mountV1Api(app, {
    deployment,
    clients,
    acceptance,
    endpointStore,
    onboardStore,
    facilitatorUrl: 'http://127.0.0.1:3002/facilitator',
    dynamicKey,
    env,
    createRelayerClient,
    gateway: {
      getSupported: async () => ({ kinds: [], extensions: [], signers: {} }),
      verify: async () => ({ isValid: true }),
      lookup: async (p) => ({
        result: settledMap.get(String(p.payload.signature)) ?? null,
        pending: false,
      }),
      settle: async (p: PaymentPayload, r: PaymentRequirements) => {
        const key = String(p.payload.signature);
        let res = settledMap.get(key);
        if (!res) {
          charges++;
          res = {
            success: true,
            network: r.network,
            transaction: hash(200 + charges),
            payer: String((p.payload.authorization as { from: string }).from),
          };
          settledMap.set(key, res);
        }
        return res;
      },
    },
  });

  return {
    app,
    dir,
    db,
    endpointStore,
    clients,
    serviceMerchant,
    ownerMerchant,
    ownerPredictedVaults,
    ownerDeployedVaults,
    getCodeLookups,
    state,
    getCharges: () => charges,
    seedServiceEndpoint: async (
      chains: number[] = [baseChainId, uniChainId],
    ) => {
      const doc = {
        deploymentId: deployment.deploymentId,
        merchantId: serviceMerchant.merchantId,
        endpointId: 'report',
        owner: serviceAccount.address,
        revision: '1',
        issuedAt: String(Number(now) - 60),
        expiresAt: String(Number(now) + 86400),
        acceptedChainIds: chains,
      };
      const sig = await serviceAccount.signMessage({
        message: merchantEndpointMessage(doc),
      });
      await endpointStore.save(serviceMerchant.merchantId, {
        document: doc,
        signature: sig,
      });
    },
    start: async () => {
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addressInfo = server.address();
      if (!addressInfo || typeof addressInfo === 'string') {
        throw new Error('Missing server address');
      }
      const baseUrl = `http://127.0.0.1:${addressInfo.port}`;
      cleanup.push(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        endpointStore.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      });
      return baseUrl;
    },
  };
}

test('GET /api/v1/manifest and /api/deployments/current expose live pools, separate coordinator observations, automator fees, and onboarding metadata', async () => {
  const fx = createV1Fixture();
  await fx.seedServiceEndpoint([baseChainId, uniChainId]);
  const url = await fx.start();

  const res = await fetch(`${url}/api/v1/manifest`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = (await res.json()) as {
    coordinator: { paused: boolean; automator: string };
    pools: Array<{
      chainId: number;
      live: { freeBalance: string; cash: string };
      coordinatorObservation: { reportedFree: string; ready: boolean };
      automator: {
        liveDirection: string;
        storedDirection: string;
        destinationFloor: string;
      };
    }>;
    corridors: Array<{
      sourceChainId: number;
      destinationChainId: number;
      sampleOneUsdc: { totalBps: string; netCredit: string };
    }>;
    onboarding: {
      enabled: boolean;
      feeAtomic: string;
      endpointId: string;
      acceptedChains: number[];
      sponsoredGas: { lasnaMandate: boolean; sourceVaultCreation: number[] };
    };
  };
  expect(body.coordinator.paused).toBe(false);
  expect(body.coordinator.automator).toBe(deployment.coordinator.automator);
  // Live freeBalance (100M / 60M) is explicitly separate from coordinatorObservation.reportedFree (95M / 62M).
  expect(body.pools[0]!.live.freeBalance).toBe('100000000');
  expect(body.pools[0]!.coordinatorObservation.reportedFree).toBe('95000000');
  expect(body.pools[1]!.live.freeBalance).toBe('60000000');
  expect(body.pools[1]!.coordinatorObservation.reportedFree).toBe('62000000');
  expect(body.pools[1]!.automator.liveDirection).toBe('scarce');
  expect(body.corridors).toHaveLength(2);
  expect(body.onboarding.enabled).toBe(true);
  expect(body.onboarding.feeAtomic).toBe('100000');
  expect(body.onboarding.endpointId).toBe('v1-onboard');
  expect(body.onboarding.acceptedChains).toEqual([baseChainId, uniChainId]);
  expect(body.onboarding.sponsoredGas).toEqual({
    lasnaMandate: true,
    sourceVaultCreation: [baseChainId, uniChainId],
  });

  const alias = await fetch(`${url}/api/deployments/current`);
  expect(alias.status).toBe(200);
  expect(alias.headers.get('cache-control')).toBe('no-store');
  expect(await alias.json()).toEqual(body);
});

test('GET /api/v1/quote validates integer atomic grossLot, computes directional scarcity fees, and reports blocking reasons honestly', async () => {
  const fx = createV1Fixture();
  const url = await fx.start();

  expect(
    (
      await fetch(
        `${url}/api/v1/quote?sourceChainId=${baseChainId}&destinationChainId=${baseChainId}&grossLot=1000000`,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await fetch(
        `${url}/api/v1/quote?sourceChainId=${baseChainId}&destinationChainId=${uniChainId}&grossLot=1.5`,
      )
    ).status,
  ).toBe(400);

  // Base (neutral: 100M) -> Unichain (scarce: 60M): 30 + (1 - 0)*15 = 45 bps
  const q1 = await fetch(
    `${url}/api/v1/quote?sourceChainId=${baseChainId}&destinationChainId=${uniChainId}&grossLot=10000000`,
  );
  expect(q1.status).toBe(200);
  const b1 = (await q1.json()) as Record<string, unknown>;
  expect(b1.totalBps).toBe('45');
  expect(b1.operatorFee).toBe('10000');
  expect(b1.poolFee).toBe('35000');
  expect(b1.totalFee).toBe('45000');
  expect(b1.netCredit).toBe('9955000');
  expect(b1.sourcePoolDirection).toBe('neutral');
  expect(b1.destinationPoolDirection).toBe('scarce');
  expect(b1.destinationFreeBalance).toBe('60000000');
  expect(b1.destinationAvailable).toBe('55000000');
  expect(b1.coordinatorObservedDestinationFree).toBe('62000000');
  expect(b1.poolSnapshotsFresh).toBe(true);
  expect(b1.executable).toBe(true);
  expect(b1.reasons).toEqual([]);
  expect(String(b1.estimatedLatencyNote)).toContain('not atomic');
  expect(String(b1.estimatedLatencyNote)).not.toMatch(
    /1s finality|1-second|guaranteed finality/i,
  );

  // Unichain (scarce: 60M) -> Base (neutral: 100M): 30 + (0 - 1)*15 = 15 bps
  const q2 = await fetch(
    `${url}/api/v1/quote?sourceChainId=${uniChainId}&destinationChainId=${baseChainId}&grossLot=10000000`,
  );
  const b2 = (await q2.json()) as Record<string, unknown>;
  expect(b2.totalBps).toBe('15');
  expect(b2.executable).toBe(true);

  // Insufficient liquidity + paused
  fx.state.paused = true;
  const q3 = await fetch(
    `${url}/api/v1/quote?sourceChainId=${baseChainId}&destinationChainId=${uniChainId}&grossLot=200000000`,
  );
  const b3 = (await q3.json()) as { executable: boolean; reasons: string[] };
  expect(b3.executable).toBe(false);
  expect(b3.reasons).toContain('coordinator_paused');
  expect(b3.reasons).toContain('insufficient_destination_liquidity');
});

test('GET /api/v1/onboard/preview returns predicted CREATE2 vault and EIP-712 SetPolicy domain/types', async () => {
  const fx = createV1Fixture();
  const url = await fx.start();

  expect(
    (
      await fetch(
        `${url}/api/v1/onboard/preview?ownerAddress=${zeroAddress}&sourceChainId=${baseChainId}`,
      )
    ).status,
  ).toBe(400);
  const res = await fetch(
    `${url}/api/v1/onboard/preview?ownerAddress=${ownerAccount.address}&sourceChainId=${uniChainId}`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.merchantId).toBe(fx.ownerMerchant.merchantId);
  expect(body.sourceVault).toBe(fx.ownerPredictedVaults.get(uniChainId));
  expect(body.vaultExists).toBe(false);
  expect(body.expectedRevision).toBe('0');
  expect((body.eip712Domain as { chainId: number }).chainId).toBe(lasnaChainId);
});

async function signOnboardInput(params: {
  sourceChainId: number;
  destinationChainId: number;
  sourceVault: Address;
  destinationRecipient?: Address;
  revision?: bigint;
  expiresAt: bigint;
  policyDeadline: bigint;
  signer?: ReturnType<typeof privateKeyToAccount>;
  endpoint?: SignedMerchantEndpoint;
}) {
  const signer = params.signer ?? ownerAccount;
  const { merchantId } = derivedPooledMerchant(
    deployment.deploymentId,
    signer.address,
  );
  const rev = params.revision ?? 0n;
  const destinationRecipient = params.destinationRecipient ?? signer.address;
  const typed = setPolicyTypedData({
    chainId: deployment.coordinator.chainId,
    verifyingContract: deployment.coordinator.mandates,
    deploymentId: deployment.deploymentId,
    merchant: merchantId,
    expectedRevision: rev,
    rules: [
      {
        poolId: deployment.pool.poolId,
        sourceChainId: BigInt(params.sourceChainId),
        sourceVault: params.sourceVault,
        destinationChainId: BigInt(params.destinationChainId),
        destinationRecipient,
        operatorRecipient: deployment.operator,
        accumulationThreshold: 1_000_000n,
        operatingFloor: 0n,
        grossLot: 1_000_000n,
        minimumNet: 990_000n,
        maximumFee: 10_000n,
        expiresAt: params.expiresAt,
      },
    ],
    deadline: params.policyDeadline,
  });
  const ownerSignature = await signer.signTypedData(typed);
  return {
    ownerAddress: signer.address,
    sourceChainId: params.sourceChainId,
    destinationChainId: params.destinationChainId,
    destinationRecipient,
    operatingFloor: '0',
    accumulationThreshold: '1000000',
    grossLot: '1000000',
    minimumNet: '990000',
    maximumFee: '10000',
    expiresAt: params.expiresAt.toString(),
    expectedRevision: rev.toString(),
    policyDeadline: params.policyDeadline.toString(),
    ownerSignature,
    ...(params.endpoint ? { endpoint: params.endpoint } : {}),
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`[${backend}] POST /api/v1/onboard validates pre-charge, settles Base & Unichain x402, sponsors vault + setPolicyBySig, handles contract recipient, replay & crash resume`, async () => {
    const fx = createV1Fixture(backend);
    await fx.seedServiceEndpoint([baseChainId, uniChainId]);
    const url = await fx.start();

    const now = BigInt(Math.floor(Date.now() / 1000));
    const expiresAt = now + 86_400n;
    const policyDeadline = now + 3_600n;
    const smartContractRecipient = addr(222);

    // 1. Pre-charge validation rejects invalid signature before emitting 402
    const badSigBody = await signOnboardInput({
      sourceChainId: baseChainId,
      destinationChainId: uniChainId,
      sourceVault: fx.ownerPredictedVaults.get(baseChainId)!,
      destinationRecipient: smartContractRecipient,
      expiresAt,
      policyDeadline,
      signer: otherAccount,
    });
    const badRes = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...badSigBody,
        ownerAddress: ownerAccount.address,
      }),
    });
    expect(badRes.status).toBe(400);
    expect(fx.getCharges()).toBe(0);

    // 2. Valid request with smart-contract destinationRecipient & dynamic-pricing endpoint -> 402 multi-chain challenge
    const epDoc = {
      deploymentId: deployment.deploymentId,
      merchantId: fx.ownerMerchant.merchantId,
      endpointId: 'signal',
      owner: ownerAccount.address,
      revision: '1',
      issuedAt: (now - 10n).toString(),
      expiresAt: expiresAt.toString(),
      acceptedChainIds: [baseChainId],
      pricing: {
        defaultAmount: '10000',
        allowDynamicPricing: true,
        minAmount: '5000',
        maxAmount: '500000',
        allowedEndpoints: ['signal', 'brief'],
      },
    };
    const epSig = await ownerAccount.signMessage({
      message: merchantEndpointMessage(epDoc),
    });
    const validBody = await signOnboardInput({
      sourceChainId: baseChainId,
      destinationChainId: uniChainId,
      sourceVault: fx.ownerPredictedVaults.get(baseChainId)!,
      destinationRecipient: smartContractRecipient,
      expiresAt,
      policyDeadline,
      endpoint: { document: epDoc, signature: epSig },
    });

    const challengeRes = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    expect(challengeRes.status).toBe(402);
    const challenge = decodePaymentRequiredHeader(
      challengeRes.headers.get('payment-required') ?? '',
    );
    expect(challenge.accepts).toHaveLength(2);
    expect(
      challenge.accepts.map((a) => [a.network, a.amount, a.extra?.endpointId]),
    ).toEqual([
      [`eip155:${baseChainId}`, '100000', 'v1-onboard'],
      [`eip155:${uniChainId}`, '100000', 'v1-onboard'],
    ]);

    // 3. Pay on Base and simulate partial failure at setPolicyBySig (after vault created & payment settled!)
    const payerKey = generatePrivateKey();
    const payer = privateKeyToAccount(payerKey);
    const payerClient = new x402Client()
      .register(`eip155:${baseChainId}`, new ExactEvmScheme(payer))
      .register(`eip155:${uniChainId}`, new ExactEvmScheme(payer));
    payerClient.setSpendControls({
      allowedAssets: challenge.accepts.map((a) => ({
        network: a.network,
        asset: a.asset,
        maxAmountPerPayment: '100000',
      })),
    });
    const basePayload = await payerClient.createPaymentPayload({
      ...challenge,
      accepts: [challenge.accepts[0]!],
    });
    const basePaymentHeader = encodePaymentSignatureHeader(basePayload);

    fx.state.failNextPolicyTx = true;
    const failedAttempt = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': basePaymentHeader,
      },
      body: JSON.stringify(validBody),
    });
    expect(failedAttempt.status).toBe(503);
    expect(fx.getCharges()).toBe(1);
    expect(fx.ownerDeployedVaults.get(baseChainId)).toBe(
      fx.ownerPredictedVaults.get(baseChainId),
    );

    // 4. Crash-resume with identical payload + payment header: skips re-charge & skips re-deploying vault!
    const resumed = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': basePaymentHeader,
      },
      body: JSON.stringify(validBody),
    });
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get('cache-control')).toBe('no-store');
    expect(fx.getCharges()).toBe(1);
    const receiptHdr = decodePaymentResponseHeader(
      resumed.headers.get('payment-response') ?? '',
    );
    expect(receiptHdr.success).toBe(true);
    expect(receiptHdr.network).toBe(`eip155:${baseChainId}`);

    const onboarded = (await resumed.json()) as {
      merchantId: Hex;
      sourceVault: Address;
      destinationRecipient: Address;
      vaultTxHash: Hex | null;
      vaultAlreadyExisted: boolean;
      policyTxHash: Hex | null;
      policyRevision: string | null;
      endpointPublished: boolean;
      facilitatorToken: string | null;
      x402AcceptsTemplate: { payTo: Address };
      envSnippet: string;
    };
    expect(onboarded.merchantId).toBe(fx.ownerMerchant.merchantId);
    expect(onboarded.sourceVault).toBe(
      fx.ownerPredictedVaults.get(baseChainId),
    );
    expect(onboarded.destinationRecipient).toBe(
      getAddress(smartContractRecipient),
    );
    expect(onboarded.vaultTxHash).toMatch(/^0xaa/);
    expect(onboarded.vaultAlreadyExisted).toBe(false);
    expect(onboarded.policyTxHash).toMatch(/^0xbb/);
    expect(onboarded.policyRevision).toBe('1');
    expect(onboarded.endpointPublished).toBe(true);
    expect(onboarded.facilitatorToken).toMatch(/^0x/);
    expect(onboarded.x402AcceptsTemplate.payTo).toBe(onboarded.sourceVault);
    expect(onboarded.envSnippet).toContain('FACILITATOR_TOKEN=');
    // Smart-contract recipient must never be checked via getCode!
    expect(fx.getCodeLookups).not.toContain(
      smartContractRecipient.toLowerCase(),
    );
    // Gas margin applied to setPolicyBySig and SweepAutomator.syncMerchant called because merchantVaults was zero!
    expect(fx.state.policyGas[1]! >= 1_200_000n).toBe(true);
    expect(
      fx.state.relayerCalls.filter(
        (c) => c.functionName === 'createMerchantVaultFor',
      ),
    ).toHaveLength(1);
    expect(
      fx.state.relayerCalls.some((c) => c.functionName === 'syncMerchant'),
    ).toBe(true);

    // 5. Completed replay returns 200 without charging or sending txs; mismatched body returns 409
    const replayed = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': basePaymentHeader,
      },
      body: JSON.stringify(validBody),
    });
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual(onboarded);
    expect(fx.getCharges()).toBe(1);

    const mismatch = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': basePaymentHeader,
      },
      body: JSON.stringify({
        ...validBody,
        grossLot: '2000000',
        accumulationThreshold: '2000000',
      }),
    });
    expect(mismatch.status).toBe(409);

    // 6. Reverse corridor 1301 -> 84532 paid on Unichain when Unichain vault already existed
    const existingUniVault = fx.ownerPredictedVaults.get(uniChainId)!;
    fx.ownerDeployedVaults.set(uniChainId, existingUniVault);
    const reverseBody = await signOnboardInput({
      sourceChainId: uniChainId,
      destinationChainId: baseChainId,
      sourceVault: existingUniVault,
      revision: 1n,
      expiresAt,
      policyDeadline,
    });
    const uniPayload = await payerClient.createPaymentPayload({
      ...challenge,
      accepts: [challenge.accepts[1]!],
    });
    const uniHeader = encodePaymentSignatureHeader(uniPayload);
    const uniRes = await fetch(`${url}/api/v1/onboard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': uniHeader,
      },
      body: JSON.stringify(reverseBody),
    });
    expect(uniRes.status).toBe(200);
    const uniResult = (await uniRes.json()) as typeof onboarded;
    expect(uniResult.vaultAlreadyExisted).toBe(true);
    expect(uniResult.vaultTxHash).toBeNull();
    expect(uniResult.policyRevision).toBe('2');
    expect(fx.getCharges()).toBe(2);
  });
}
