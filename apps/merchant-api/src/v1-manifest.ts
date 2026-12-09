import express, { type Request, type Response, type Router } from 'express';
import {
  derivedPooledMerchant,
  isPositiveUint256,
  pooledAbis,
  type PooledAcceptance,
  type PooledDeployment,
  type PooledRoute,
} from '@reactive402/shared/pooled';
import { getAddress, type Address, type Hex, type PublicClient } from 'viem';
import {
  directionFor as policyDirectionFor,
  feeAmounts as policyFeeAmounts,
  localPricing,
  type Direction,
} from './pooled-policy.js';

const directionNames = ['scarce', 'neutral', 'excess'] as const;
const ONE_USDC = 1_000_000n;
const ESTIMATED_LATENCY_NOTE =
  'Indicative quote only. Testnet sweeps typically settle in ~5-15 seconds after threshold trigger assuming canonical origin receipts and funded Reactive Network callback delivery. Cross-chain settlement is asynchronous and not atomic; final fees are evaluated on-chain by SweepAutomator at openIntent time.';

export function relayerKeyForChain(
  chainId: number,
  env: Record<string, string | undefined> = process.env,
): Hex | null {
  const raw =
    env[`ONBOARD_RELAYER_PRIVATE_KEY_${chainId}`]?.trim() ||
    env.ONBOARD_RELAYER_PRIVATE_KEY?.trim() ||
    '';
  if (!raw) return null;
  return /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
}

export interface V1ManifestOptions {
  deployment: PooledDeployment;
  clients: ReadonlyMap<number, PublicClient>;
  acceptance?: PooledAcceptance;
  dynamicKey?: string | undefined;
  env?: Record<string, string | undefined>;
}

interface LivePoolVault {
  cash: bigint;
  accountedCash: bigint;
  freeBalance: bigint;
  payoutReserved: bigint;
  pendingDeposits: bigint;
  provisionalSource: bigint;
  exitClaims: bigint;
  operatorFeesPayable: bigint;
  poolFeesEarned: bigint;
  epoch: bigint;
  appliedEpoch: bigint;
}

interface PricingSnapshot {
  entryLow: bigint;
  exitLow: bigint;
  target: bigint;
  exitHigh: bigint;
  entryHigh: bigint;
  minimumTotalBps: bigint;
  maximumTotalBps: bigint;
  automationBps: bigint;
  basePoolBps: bigint;
  scarcityBps: bigint;
  freshnessSeconds: bigint;
  quoteSeconds: bigint;
  prepareSeconds: bigint;
}

function getClient(
  clients: ReadonlyMap<number, PublicClient>,
  chainId: number,
): PublicClient {
  const client = clients.get(chainId);
  if (!client) throw new Error(`Missing RPC client for chain ${chainId}`);
  return client;
}

async function readPoolVaultBalances(
  client: PublicClient,
  address: Address,
): Promise<LivePoolVault> {
  const abi = pooledAbis.PoolVault;
  const read = (
    functionName:
      | 'cash'
      | 'accountedCash'
      | 'freeBalance'
      | 'payoutReserved'
      | 'pendingDeposits'
      | 'provisionalSource'
      | 'exitClaims'
      | 'operatorFeesPayable'
      | 'poolFeesEarned'
      | 'epoch'
      | 'appliedEpoch',
  ) => client.readContract({ abi, address, functionName });
  const [
    cash,
    accountedCash,
    freeBalance,
    payoutReserved,
    pendingDeposits,
    provisionalSource,
    exitClaims,
    operatorFeesPayable,
    poolFeesEarned,
    epoch,
    appliedEpoch,
  ] = await Promise.all([
    read('cash'),
    read('accountedCash'),
    read('freeBalance'),
    read('payoutReserved'),
    read('pendingDeposits'),
    read('provisionalSource'),
    read('exitClaims'),
    read('operatorFeesPayable'),
    read('poolFeesEarned'),
    read('epoch'),
    read('appliedEpoch'),
  ]);
  return {
    cash,
    accountedCash,
    freeBalance,
    payoutReserved,
    pendingDeposits,
    provisionalSource,
    exitClaims,
    operatorFeesPayable,
    poolFeesEarned,
    epoch,
    appliedEpoch,
  };
}

function serializePricing(p: PricingSnapshot) {
  return {
    entryLow: p.entryLow.toString(),
    exitLow: p.exitLow.toString(),
    target: p.target.toString(),
    exitHigh: p.exitHigh.toString(),
    entryHigh: p.entryHigh.toString(),
    minimumTotalBps: p.minimumTotalBps.toString(),
    maximumTotalBps: p.maximumTotalBps.toString(),
    automationBps: p.automationBps.toString(),
    basePoolBps: p.basePoolBps.toString(),
    scarcityBps: p.scarcityBps.toString(),
    freshnessSeconds: p.freshnessSeconds.toString(),
    quoteSeconds: p.quoteSeconds.toString(),
    prepareSeconds: p.prepareSeconds.toString(),
  };
}

function defaultPricingSnapshot(): PricingSnapshot {
  return {
    entryLow: localPricing.band.entryLow,
    exitLow: localPricing.band.exitLow,
    target: localPricing.band.target,
    exitHigh: localPricing.band.exitHigh,
    entryHigh: localPricing.band.entryHigh,
    minimumTotalBps: localPricing.minimumTotalBps,
    maximumTotalBps: localPricing.maximumTotalBps,
    automationBps: localPricing.automationBps,
    basePoolBps: localPricing.basePoolBps,
    scarcityBps: localPricing.scarcityBps,
    freshnessSeconds: localPricing.freshnessSeconds,
    quoteSeconds: localPricing.quoteSeconds,
    prepareSeconds: localPricing.prepareSeconds,
  };
}

async function readChainAndAutomatorState(
  deployment: PooledDeployment,
  clients: ReadonlyMap<number, PublicClient>,
  routes: readonly PooledRoute[],
) {
  const coordClient = getClient(clients, deployment.coordinator.chainId);
  const coordAddress = deployment.coordinator.address;
  const automatorAddress = deployment.coordinator.automator;

  const [
    coordBlock,
    paused,
    activeMatch,
    shareRegisterGated,
    poolStates,
    observations,
    rawPricing,
    automatorPerRoute,
  ] = await Promise.all([
    coordClient.getBlock(),
    coordClient.readContract({
      abi: pooledAbis.PooledCoordinator,
      address: coordAddress,
      functionName: 'paused',
      args: [deployment.pool.poolId],
    }),
    coordClient.readContract({
      abi: pooledAbis.PooledCoordinator,
      address: coordAddress,
      functionName: 'activeMatch',
      args: [deployment.pool.poolId],
    }),
    coordClient.readContract({
      abi: pooledAbis.PoolShareRegister,
      address: deployment.pool.shareRegister,
      functionName: 'gated',
    }),
    Promise.all(
      routes.map((route) =>
        readPoolVaultBalances(
          getClient(clients, route.chainId),
          route.poolVault,
        ),
      ),
    ),
    Promise.all(
      routes.map((route) =>
        coordClient.readContract({
          abi: pooledAbis.PooledCoordinator,
          address: coordAddress,
          functionName: 'observation',
          args: [BigInt(route.chainId), route.poolVault],
        }),
      ),
    ),
    automatorAddress
      ? coordClient.readContract({
          abi: pooledAbis.SweepAutomator,
          address: automatorAddress,
          functionName: 'pricing',
        })
      : Promise.resolve(null),
    automatorAddress
      ? Promise.all(
          routes.map((route) =>
            Promise.all([
              coordClient.readContract({
                abi: pooledAbis.SweepAutomator,
                address: automatorAddress,
                functionName: 'poolDirection',
                args: [BigInt(route.chainId)],
              }),
              coordClient.readContract({
                abi: pooledAbis.SweepAutomator,
                address: automatorAddress,
                functionName: 'poolObservedAt',
                args: [BigInt(route.chainId)],
              }),
              coordClient.readContract({
                abi: pooledAbis.SweepAutomator,
                address: automatorAddress,
                functionName: 'destinationFloors',
                args: [BigInt(route.chainId)],
              }),
            ]),
          ),
        )
      : Promise.resolve(null),
  ]);

  const pricing: PricingSnapshot = rawPricing
    ? {
        entryLow: rawPricing[0],
        exitLow: rawPricing[1],
        target: rawPricing[2],
        exitHigh: rawPricing[3],
        entryHigh: rawPricing[4],
        minimumTotalBps: rawPricing[5],
        maximumTotalBps: rawPricing[6],
        automationBps: rawPricing[7],
        basePoolBps: rawPricing[8],
        scarcityBps: rawPricing[9],
        freshnessSeconds: rawPricing[10],
        quoteSeconds: rawPricing[11],
        prepareSeconds: rawPricing[12],
      }
    : defaultPricingSnapshot();

  const perRoute = await Promise.all(
    routes.map(async (route, index) => {
      const live = poolStates[index]!;
      const obs = observations[index]!;
      const auto = automatorPerRoute?.[index];
      const storedDirectionIndex = auto ? Number(auto[0]) : 1;
      const poolObservedAt = auto ? auto[1] : 0n;
      const destinationFloor = auto ? auto[2] : 0n;
      const liveDirectionIndex = automatorAddress
        ? Number(
            await coordClient.readContract({
              abi: pooledAbis.SweepAutomator,
              address: automatorAddress,
              functionName: 'directionFor',
              args: [live.freeBalance, storedDirectionIndex],
            }),
          )
        : directionNames.indexOf(
            policyDirectionFor(
              live.freeBalance,
              {
                entryLow: pricing.entryLow,
                exitLow: pricing.exitLow,
                target: pricing.target,
                exitHigh: pricing.exitHigh,
                entryHigh: pricing.entryHigh,
              },
              'neutral',
            ),
          );
      return {
        route,
        live,
        observation: {
          ready: obs[0],
          cash: obs[1],
          reportedFree: obs[2],
          generation: obs[3],
          blockNumber: obs[4],
          logIndex: obs[5],
        },
        storedDirectionIndex,
        liveDirectionIndex,
        poolObservedAt,
        destinationFloor,
      };
    }),
  );

  return {
    coordClient,
    coordTimestamp: coordBlock.timestamp,
    paused,
    activeMatch,
    shareRegisterGated,
    automatorAddress,
    pricing,
    perRoute,
  };
}

async function computeFeeQuote(
  coordClient: PublicClient,
  automatorAddress: Address | undefined,
  grossLot: bigint,
  srcDirIdx: number,
  dstDirIdx: number,
) {
  if (automatorAddress) {
    const [operatorFee, poolFee, netCredit, totalBps] =
      await coordClient.readContract({
        abi: pooledAbis.SweepAutomator,
        address: automatorAddress,
        functionName: 'feeAmounts',
        args: [grossLot, srcDirIdx, dstDirIdx],
      });
    return {
      operatorFee,
      poolFee,
      totalFee: operatorFee + poolFee,
      netCredit,
      totalBps,
    };
  }
  const srcDir: Direction = directionNames[srcDirIdx] ?? 'neutral';
  const dstDir: Direction = directionNames[dstDirIdx] ?? 'neutral';
  return policyFeeAmounts(grossLot, srcDir, dstDir);
}

async function resolveOnboardingMetadata(options: V1ManifestOptions) {
  const env = options.env ?? process.env;
  const owner = env.AGENT_SERVICE_OWNER?.trim();
  const lasnaSponsored = Boolean(
    relayerKeyForChain(options.deployment.coordinator.chainId, env),
  );
  const sourceVaultCreation = options.deployment.routes
    .filter((route) => Boolean(relayerKeyForChain(route.chainId, env)))
    .map((route) => route.chainId);

  let acceptedChains: number[] = [];
  if (owner && options.dynamicKey && options.acceptance) {
    try {
      const serviceMerchant = derivedPooledMerchant(
        options.deployment.deploymentId,
        getAddress(owner),
      );
      const read = await options.acceptance.read(serviceMerchant.merchantId);
      acceptedChains = read.accepts.map((item) =>
        Number(item.network.replace('eip155:', '')),
      );
    } catch {
      acceptedChains = [];
    }
  }

  return {
    enabled:
      Boolean(owner) &&
      Boolean(options.dynamicKey) &&
      lasnaSponsored &&
      acceptedChains.length > 0,
    endpoint: '/api/v1/onboard',
    previewEndpoint: '/api/v1/onboard/preview',
    feeAtomic: '100000',
    feeFormatted: '0.10 USDC',
    endpointId: 'v1-onboard',
    acceptedChains,
    sponsoredGas: {
      lasnaMandate: lasnaSponsored,
      sourceVaultCreation,
    },
  };
}

function createV1ManifestHandlers(options: V1ManifestOptions) {
  const { deployment, clients } = options;

  const manifestHandler = async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const [state, onboarding] = await Promise.all([
        readChainAndAutomatorState(deployment, clients, deployment.routes),
        resolveOnboardingMetadata(options),
      ]);
      const corridors = await Promise.all(
        state.perRoute.flatMap((src) =>
          state.perRoute
            .filter((dst) => dst.route.chainId !== src.route.chainId)
            .map(async (dst) => {
              const sample = await computeFeeQuote(
                state.coordClient,
                state.automatorAddress,
                ONE_USDC,
                src.liveDirectionIndex,
                dst.liveDirectionIndex,
              );
              const destinationAvailable =
                dst.live.freeBalance > dst.destinationFloor
                  ? dst.live.freeBalance - dst.destinationFloor
                  : 0n;
              return {
                sourceChainId: src.route.chainId,
                destinationChainId: dst.route.chainId,
                sourcePoolDirection:
                  directionNames[src.liveDirectionIndex] ?? 'neutral',
                destinationPoolDirection:
                  directionNames[dst.liveDirectionIndex] ?? 'neutral',
                destinationFloor: dst.destinationFloor.toString(),
                destinationFreeBalance: dst.live.freeBalance.toString(),
                destinationAvailable: destinationAvailable.toString(),
                sampleOneUsdc: {
                  grossLot: ONE_USDC.toString(),
                  operatorFee: sample.operatorFee.toString(),
                  poolFee: sample.poolFee.toString(),
                  totalFee: sample.totalFee.toString(),
                  netCredit: sample.netCredit.toString(),
                  totalBps: sample.totalBps.toString(),
                },
              };
            }),
        ),
      );

      res.json({
        protocolVersion: deployment.protocolVersion,
        release: deployment.release,
        deploymentId: deployment.deploymentId,
        operator: deployment.operator,
        coordinator: {
          chainId: deployment.coordinator.chainId,
          address: deployment.coordinator.address,
          ...(deployment.coordinator.automator
            ? { automator: deployment.coordinator.automator }
            : {}),
          mandates: deployment.coordinator.mandates,
          system: deployment.coordinator.system,
          startBlock: deployment.coordinator.startBlock,
          paused: state.paused,
          activeMatch: state.activeMatch,
          shareRegisterGated: state.shareRegisterGated,
          blockTimestamp: state.coordTimestamp.toString(),
        },
        pool: {
          poolId: deployment.pool.poolId,
          shareRegister: deployment.pool.shareRegister,
        },
        routes: deployment.routes.map(
          ({
            chainId,
            startBlock,
            token,
            decimals,
            router,
            callbackProxy,
            poolVault,
            correctiveVault,
          }) => ({
            chainId,
            startBlock,
            token,
            decimals,
            router,
            callbackProxy,
            poolVault,
            correctiveVault,
          }),
        ),
        pools: state.perRoute.map((entry) => ({
          chainId: entry.route.chainId,
          poolVault: entry.route.poolVault,
          token: entry.route.token,
          live: {
            cash: entry.live.cash.toString(),
            accountedCash: entry.live.accountedCash.toString(),
            freeBalance: entry.live.freeBalance.toString(),
            payoutReserved: entry.live.payoutReserved.toString(),
            pendingDeposits: entry.live.pendingDeposits.toString(),
            provisionalSource: entry.live.provisionalSource.toString(),
            exitClaims: entry.live.exitClaims.toString(),
            operatorFeesPayable: entry.live.operatorFeesPayable.toString(),
            poolFeesEarned: entry.live.poolFeesEarned.toString(),
            epoch: entry.live.epoch.toString(),
            appliedEpoch: entry.live.appliedEpoch.toString(),
          },
          coordinatorObservation: {
            ready: entry.observation.ready,
            cash: entry.observation.cash.toString(),
            reportedFree: entry.observation.reportedFree.toString(),
            generation: entry.observation.generation.toString(),
            blockNumber: entry.observation.blockNumber.toString(),
            logIndex: entry.observation.logIndex.toString(),
          },
          automator: state.automatorAddress
            ? {
                storedDirection:
                  directionNames[entry.storedDirectionIndex] ?? 'neutral',
                liveDirection:
                  directionNames[entry.liveDirectionIndex] ?? 'neutral',
                poolObservedAt: entry.poolObservedAt.toString(),
                destinationFloor: entry.destinationFloor.toString(),
              }
            : null,
        })),
        pricing: serializePricing(state.pricing),
        corridors,
        onboarding,
      });
    } catch {
      res.status(503).json({ error: 'manifest_unavailable' });
    }
  };

  const quoteHandler = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const sourceChainId = Number(req.query.sourceChainId);
    const destinationChainId = Number(req.query.destinationChainId);
    const grossLotRaw =
      typeof req.query.grossLot === 'string' ? req.query.grossLot.trim() : '';

    const srcRoute = deployment.routes.find((r) => r.chainId === sourceChainId);
    const dstRoute = deployment.routes.find(
      (r) => r.chainId === destinationChainId,
    );
    if (
      !Number.isInteger(sourceChainId) ||
      !Number.isInteger(destinationChainId) ||
      !srcRoute ||
      !dstRoute ||
      sourceChainId === destinationChainId ||
      !isPositiveUint256(grossLotRaw)
    ) {
      res.status(400).json({ error: 'invalid_quote_parameters' });
      return;
    }

    const grossLot = BigInt(grossLotRaw);
    try {
      const state = await readChainAndAutomatorState(deployment, clients, [
        srcRoute,
        dstRoute,
      ]);
      const src = state.perRoute[0]!;
      const dst = state.perRoute[1]!;
      const quote = await computeFeeQuote(
        state.coordClient,
        state.automatorAddress,
        grossLot,
        src.liveDirectionIndex,
        dst.liveDirectionIndex,
      );
      const destinationAvailable =
        dst.live.freeBalance > dst.destinationFloor
          ? dst.live.freeBalance - dst.destinationFloor
          : 0n;

      const isFresh = (ready: boolean, observedAt: bigint) => {
        if (!ready) return false;
        if (
          state.automatorAddress &&
          state.pricing.freshnessSeconds > 0n &&
          observedAt > 0n &&
          state.coordTimestamp > observedAt + state.pricing.freshnessSeconds
        ) {
          return false;
        }
        return true;
      };
      const poolSnapshotsFresh =
        isFresh(src.observation.ready, src.poolObservedAt) &&
        isFresh(dst.observation.ready, dst.poolObservedAt);

      const reasons: string[] = [];
      if (state.paused) reasons.push('coordinator_paused');
      if (state.shareRegisterGated) reasons.push('share_register_gated');
      if (quote.netCredit <= 0n) reasons.push('net_credit_non_positive');
      if (quote.totalFee * 10_000n > grossLot * state.pricing.maximumTotalBps)
        reasons.push('fee_exceeds_max_bps');
      if (destinationAvailable < quote.netCredit)
        reasons.push('insufficient_destination_liquidity');

      const executable = reasons.length === 0;

      res.json({
        sourceChainId,
        destinationChainId,
        grossLot: grossLot.toString(),
        operatorFee: quote.operatorFee.toString(),
        poolFee: quote.poolFee.toString(),
        totalFee: quote.totalFee.toString(),
        netCredit: quote.netCredit.toString(),
        totalBps: quote.totalBps.toString(),
        sourcePoolDirection:
          directionNames[src.liveDirectionIndex] ?? 'neutral',
        destinationPoolDirection:
          directionNames[dst.liveDirectionIndex] ?? 'neutral',
        destinationFloor: dst.destinationFloor.toString(),
        destinationFreeBalance: dst.live.freeBalance.toString(),
        destinationAvailable: destinationAvailable.toString(),
        coordinatorObservedDestinationFree:
          dst.observation.reportedFree.toString(),
        poolSnapshotsFresh,
        executable,
        reasons,
        estimatedLatencyNote: ESTIMATED_LATENCY_NOTE,
      });
    } catch {
      res.status(503).json({ error: 'quote_unavailable' });
    }
  };

  return { manifestHandler, quoteHandler };
}

export function createV1Router(options: V1ManifestOptions): {
  router: Router;
  manifestHandler: (req: Request, res: Response) => Promise<void>;
} {
  const router = express.Router();
  router.use(express.json({ limit: '32kb' }));
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const { manifestHandler, quoteHandler } = createV1ManifestHandlers(options);
  router.get('/manifest', manifestHandler);
  router.get('/quote', quoteHandler);
  return { router, manifestHandler };
}
