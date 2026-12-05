import { abis } from '@reactive402/shared';
import {
  pooledAbis,
  pooledMerchantVault,
  type PooledDeployment,
  type PooledFeeView,
  type PooledFundingView,
  type PooledIntentView,
  type PooledInventoryView,
  type PooledMerchantBalanceView,
  type PooledObservation,
  type PooledPolicyView,
  type PooledPositionView,
  type PooledSignalView,
  type PooledSourceRuleView,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import { erc20Abi, getAbiItem, zeroAddress, zeroHash, type Hex } from 'viem';
import { client, pooledLogs } from './local.js';

const C = pooledAbis.PooledCoordinator;
const R = pooledAbis.PooledRouter;
const V = pooledAbis.PoolVault;
const S = pooledAbis.PoolShareRegister;
const M = pooledAbis.TreasuryMandates;
const A = pooledAbis.SweepAutomator;
const VaultAbi = abis.Vault;

const matchOpenedEvent = getAbiItem({ abi: C, name: 'MatchOpened' });
const policyUpdatedEvent = getAbiItem({ abi: M, name: 'PolicyUpdated' });
const sourceAllocatedEvent = getAbiItem({ abi: R, name: 'SourceAllocated' });
const feeCollectedEvent = getAbiItem({ abi: V, name: 'FeeCollected' });

const decisions = ['NONE', 'COMMIT', 'CANCEL'] as const;
const legStates = [
  'UNKNOWN',
  'PREPARED',
  'REJECTED',
  'CANCELLED',
  'COMMITTED_UNPAID',
  'PAID',
] as const;
const directions = ['scarce', 'neutral', 'excess'] as const;

const defaultQuoteInputs = {
  revision: '1',
  band: {
    entryLow: '75000000',
    exitLow: '90000000',
    target: '100000000',
    exitHigh: '110000000',
    entryHigh: '125000000',
  },
  minimumTotalBps: '12',
  maximumTotalBps: '65',
  automationBps: '10',
  basePoolBps: '20',
  scarcityBps: '15',
  freshnessSeconds: '120',
  quoteSeconds: '45',
  prepareSeconds: '60',
  minimumNativeReserve: '1000000000000000',
};

function obs(
  chainId: number,
  blockNumber: bigint,
  blockHash: Hex,
  timestamp: bigint,
  txHash: Hex | null = null,
  logIndex: number | null = null,
): PooledObservation {
  return {
    chainId,
    blockNumber: blockNumber.toString(),
    blockHash,
    txHash,
    logIndex,
    timestamp: timestamp.toString(),
  };
}

function directionFor(free: bigint): 'scarce' | 'neutral' | 'excess' {
  if (free <= 75_000_000n) return 'scarce';
  if (free >= 125_000_000n) return 'excess';
  return 'neutral';
}

export async function readTreasuryView(
  d: PooledDeployment,
): Promise<PooledTreasuryView> {
  const coordClient = client(d.coordinator.chainId);
  const coordBlock = await coordClient.getBlock();
  const coordObs = obs(
    d.coordinator.chainId,
    coordBlock.number,
    coordBlock.hash,
    coordBlock.timestamp,
  );
  const coordContract = { abi: C, address: d.coordinator.address } as const;
  const regContract = { abi: S, address: d.pool.shareRegister } as const;

  const [
    coordFunding,
    paused,
    gated,
    openedLogs,
    policyLogs,
    automatorFunding,
  ] = await Promise.all([
    coordClient.readContract({
      ...coordContract,
      functionName: 'fundingStatus',
    }),
    coordClient.readContract({
      ...coordContract,
      functionName: 'paused',
      args: [d.pool.poolId],
    }),
    coordClient.readContract({ ...regContract, functionName: 'gated' }),
    pooledLogs(
      d,
      d.coordinator.chainId,
      'match-opened',
      BigInt(d.coordinator.startBlock),
      (fromBlock, toBlock) =>
        coordClient.getLogs({
          address: d.coordinator.address,
          event: matchOpenedEvent,
          fromBlock,
          toBlock,
          strict: true,
        }),
      coordBlock,
    ).catch(() => []),
    pooledLogs(
      d,
      d.coordinator.chainId,
      'policy-updated',
      BigInt(d.coordinator.startBlock),
      (fromBlock, toBlock) =>
        coordClient.getLogs({
          address: d.coordinator.mandates,
          event: policyUpdatedEvent,
          fromBlock,
          toBlock,
          strict: true,
        }),
      coordBlock,
    ).catch(() => []),
    d.coordinator.automator
      ? coordClient.readContract({
          abi: A,
          address: d.coordinator.automator,
          functionName: 'fundingStatus',
        })
      : Promise.resolve(null),
  ]);

  const feeReserves: PooledFundingView[] = [
    {
      chainId: d.coordinator.chainId,
      provider: d.coordinator.system,
      target: d.coordinator.address,
      nativeBalance: coordFunding[0].toString(),
      reserve: coordFunding[1].toString(),
      debt: coordFunding[2].toString(),
      unit: 'wei',
      observation: coordObs,
    },
  ];
  if (d.coordinator.automator && automatorFunding) {
    feeReserves.push({
      chainId: d.coordinator.chainId,
      provider: d.coordinator.system,
      target: d.coordinator.automator,
      nativeBalance: automatorFunding[0].toString(),
      reserve: automatorFunding[1].toString(),
      debt: automatorFunding[2].toString(),
      unit: 'wei',
      observation: coordObs,
    });
  }

  const inventory: PooledInventoryView[] = [];
  const signals: PooledSignalView[] = [];
  const merchantBalances: PooledMerchantBalanceView[] = [];
  const fees: PooledFeeView[] = [];

  for (const route of d.routes) {
    const rpc = client(route.chainId);
    const block = await rpc.getBlock();
    const readObs = obs(
      route.chainId,
      block.number,
      block.hash,
      block.timestamp,
    );
    const pv = { abi: V, address: route.poolVault } as const;
    const [
      routerFunding,
      cash,
      free,
      payoutReserved,
      exitClaims,
      operatorFeesPayable,
      pendingDeposits,
      provisionalSource,
      unsolicitedCash,
      accountedCash,
      coordPoolObs,
      autoDir,
      allocLogs,
      collectedLogs,
    ] = await Promise.all([
      rpc.readContract({
        abi: R,
        address: route.router,
        functionName: 'fundingStatus',
      }),
      rpc.readContract({
        abi: erc20Abi,
        address: route.token,
        functionName: 'balanceOf',
        args: [route.poolVault],
      }),
      rpc.readContract({ ...pv, functionName: 'freeBalance' }),
      rpc.readContract({ ...pv, functionName: 'payoutReserved' }),
      rpc.readContract({ ...pv, functionName: 'exitClaims' }),
      rpc.readContract({ ...pv, functionName: 'operatorFeesPayable' }),
      rpc.readContract({ ...pv, functionName: 'pendingDeposits' }),
      rpc.readContract({ ...pv, functionName: 'provisionalSource' }),
      rpc.readContract({ ...pv, functionName: 'unsolicitedCash' }),
      rpc.readContract({ ...pv, functionName: 'accountedCash' }),
      coordClient.readContract({
        ...coordContract,
        functionName: 'observation',
        args: [BigInt(route.chainId), route.poolVault],
      }),
      d.coordinator.automator
        ? coordClient.readContract({
            abi: A,
            address: d.coordinator.automator,
            functionName: 'poolDirection',
            args: [BigInt(route.chainId)],
          })
        : Promise.resolve(null),
      pooledLogs(
        d,
        route.chainId,
        'source-allocated',
        BigInt(route.startBlock),
        (fromBlock, toBlock) =>
          rpc.getLogs({
            address: route.router,
            event: sourceAllocatedEvent,
            fromBlock,
            toBlock,
            strict: true,
          }),
        block,
      ).catch(() => []),
      pooledLogs(
        d,
        route.chainId,
        'fee-collected',
        BigInt(route.startBlock),
        (fromBlock, toBlock) =>
          rpc.getLogs({
            address: route.poolVault,
            event: feeCollectedEvent,
            fromBlock,
            toBlock,
            strict: true,
          }),
        block,
      ).catch(() => []),
    ]);

    feeReserves.push({
      chainId: route.chainId,
      provider: route.callbackProxy,
      target: route.router,
      nativeBalance: routerFunding[0].toString(),
      reserve: routerFunding[1].toString(),
      debt: routerFunding[2].toString(),
      unit: 'wei',
      observation: readObs,
    });

    const poolState = coordPoolObs[0] ? 'ready' : 'stale';
    inventory.push({
      chainId: route.chainId,
      token: route.token,
      vault: route.poolVault,
      cash: cash.toString(),
      free: free.toString(),
      observedCash: coordPoolObs[0] ? coordPoolObs[1].toString() : null,
      reportedFree: coordPoolObs[0] ? coordPoolObs[2].toString() : null,
      payoutReserved: payoutReserved.toString(),
      exitClaims: exitClaims.toString(),
      operatorFeesPayable: operatorFeesPayable.toString(),
      pendingDeposits: pendingDeposits.toString(),
      provisionalSource: provisionalSource.toString(),
      unsolicitedCash: unsolicitedCash.toString(),
      deficit: (accountedCash > cash ? accountedCash - cash : 0n).toString(),
      state: poolState,
      observation: coordPoolObs[0] ? coordObs : null,
      inventoryRead: readObs,
    });

    signals.push({
      ...defaultQuoteInputs.band,
      chainId: route.chainId,
      revision: '1',
      state: poolState,
      direction:
        autoDir !== null
          ? (directions[autoDir] ?? 'neutral')
          : directionFor(free),
      observation: coordPoolObs[0] ? coordObs : null,
    });

    for (const l of allocLogs) {
      fees.push({
        kind: 'allocated',
        chainId: route.chainId,
        matchId: l.args.matchId,
        recipient: l.args.recipient,
        gross: l.args.gross.toString(),
        operatorFee: l.args.operatorFee.toString(),
        poolFee: l.args.poolFee.toString(),
        observation: obs(
          route.chainId,
          l.blockNumber,
          l.blockHash,
          block.timestamp,
          l.transactionHash,
          l.logIndex,
        ),
      });
    }
    for (const l of collectedLogs) {
      fees.push({
        kind: 'collected',
        chainId: route.chainId,
        matchId: l.args.id,
        recipient: l.args.recipient,
        gross: null,
        operatorFee: l.args.amount.toString(),
        poolFee: null,
        observation: obs(
          route.chainId,
          l.blockNumber,
          l.blockHash,
          block.timestamp,
          l.transactionHash,
          l.logIndex,
        ),
      });
    }

    for (const m of d.merchants) {
      const mv = pooledMerchantVault(route, m.merchantId);
      const [mCash, mFree, mRes, mObs] = await Promise.all([
        rpc.readContract({
          abi: erc20Abi,
          address: route.token,
          functionName: 'balanceOf',
          args: [mv],
        }),
        rpc.readContract({
          abi: VaultAbi,
          address: mv,
          functionName: 'freeBalance',
        }),
        rpc.readContract({
          abi: VaultAbi,
          address: mv,
          functionName: 'reserved',
        }),
        coordClient.readContract({
          ...coordContract,
          functionName: 'observation',
          args: [BigInt(route.chainId), mv],
        }),
      ]);
      merchantBalances.push({
        merchantId: m.merchantId,
        chainId: route.chainId,
        token: route.token,
        vault: mv,
        cash: mCash.toString(),
        free: mFree.toString(),
        reserved: mRes.toString(),
        observedCash: mObs[0] ? mObs[1].toString() : null,
        reportedFree: mObs[0] ? mObs[2].toString() : null,
        state: mObs[0] ? 'ready' : 'stale',
        observation: mObs[0] ? coordObs : null,
        inventoryRead: readObs,
      });
    }
  }

  const unfundedReserve = feeReserves.some(
    (r) => BigInt(r.debt) > 0n || BigInt(r.reserve) === 0n,
  );
  const blockReason = unfundedReserve
    ? 'native_funding'
    : paused
      ? 'treasury_paused'
      : null;

  const merchantIds = new Set<Hex>(d.merchants.map((m) => m.merchantId));
  for (const l of policyLogs) merchantIds.add(l.args.merchantId);

  const policies: PooledPolicyView[] = [];
  for (const merchantId of merchantIds) {
    const rev = await coordClient.readContract({
      abi: M,
      address: d.coordinator.mandates,
      functionName: 'revision',
      args: [merchantId],
    });
    if (rev === 0n) continue;
    const sources: PooledSourceRuleView[] = [];
    for (const route of d.routes) {
      const [cfgRev, rule] = await coordClient.readContract({
        abi: M,
        address: d.coordinator.mandates,
        functionName: 'sourceRule',
        args: [merchantId, BigInt(route.chainId)],
      });
      if (cfgRev === rev && rule.sourceVault !== zeroAddress) {
        sources.push({
          poolId: rule.poolId,
          sourceChainId: rule.sourceChainId.toString(),
          sourceVault: rule.sourceVault,
          destinationChainId: rule.destinationChainId.toString(),
          destinationRecipient: rule.destinationRecipient,
          operatorRecipient: rule.operatorRecipient,
          accumulationThreshold: rule.accumulationThreshold.toString(),
          operatingFloor: rule.operatingFloor.toString(),
          grossLot: rule.grossLot.toString(),
          minimumNet: rule.minimumNet.toString(),
          maximumFee: rule.maximumFee.toString(),
          expiresAt: rule.expiresAt.toString(),
        });
      }
    }
    policies.push({
      merchantId,
      revision: rev.toString(),
      mode: sources.length === 0 ? 'paused' : 'strict',
      destinationsInPreferenceOrder: sources.map((s) =>
        Number(s.destinationChainId),
      ),
      allowRetainLocally: false,
      sources,
      evaluations: sources.flatMap((s) => {
        if (blockReason)
          return [
            {
              sourceChainId: Number(s.sourceChainId),
              observation: coordObs,
              reason: blockReason,
            },
          ];
        const dstInv = inventory.find(
          (i) => i.chainId === Number(s.destinationChainId),
        );
        if (dstInv && BigInt(dstInv.free) < BigInt(s.minimumNet) + 1_000_000n)
          return [
            {
              sourceChainId: Number(s.sourceChainId),
              observation: coordObs,
              reason: 'destination_inventory',
            },
          ];
        return [];
      }),
      observation: coordObs,
    });
  }

  const intents: PooledIntentView[] = await Promise.all(
    openedLogs.map(async (l) => {
      const matchId = l.args.matchId;
      const t = l.args.terms;
      const [decisionIdx, srcIdx, dstIdx, allocated, terminal] =
        await coordClient.readContract({
          ...coordContract,
          functionName: 'matchStatus',
          args: [matchId],
        });
      const decision = decisions[decisionIdx] ?? 'NONE';
      const source = legStates[srcIdx] ?? 'UNKNOWN';
      const destination = legStates[dstIdx] ?? 'UNKNOWN';
      const status = terminal
        ? decision === 'COMMIT'
          ? 'COMPLETED'
          : 'CANCELLED'
        : decision === 'COMMIT'
          ? 'COMMITTED'
          : decision === 'CANCEL'
            ? 'CANCELLING'
            : 'PREPARING';
      return {
        matchId,
        terms: {
          deploymentId: t.deploymentId,
          coordinatorChainId: t.coordinatorChainId.toString(),
          coordinator: t.coordinator,
          poolId: t.poolId,
          merchantId: t.merchantId,
          participantId: t.participantId,
          authorizationKind: t.authorizationKind,
          authorizationDigest: t.authorizationDigest,
          intentNonce: t.intentNonce.toString(),
          policyRevision: t.policyRevision.toString(),
          sourceChainId: t.sourceChainId.toString(),
          sourceRouter: t.sourceRouter,
          sourceToken: t.sourceToken,
          sourceVault: t.sourceVault,
          sourcePoolVault: t.sourcePoolVault,
          sourceOperatingFloor: t.sourceOperatingFloor.toString(),
          destinationChainId: t.destinationChainId.toString(),
          destinationRouter: t.destinationRouter,
          destinationToken: t.destinationToken,
          destinationPoolVault: t.destinationPoolVault,
          destinationRecipient: t.destinationRecipient,
          operatorRecipient: t.operatorRecipient,
          grossDebit: t.grossDebit.toString(),
          netCredit: t.netCredit.toString(),
          operatorFee: t.operatorFee.toString(),
          poolFee: t.poolFee.toString(),
          quoteExpiresAt: t.quoteExpiresAt.toString(),
          prepareDeadline: t.prepareDeadline.toString(),
        },
        decision,
        status,
        source,
        destination,
        allocated,
        observation: obs(
          d.coordinator.chainId,
          l.blockNumber,
          l.blockHash,
          coordBlock.timestamp,
          l.transactionHash,
          l.logIndex,
        ),
        recovery:
          !terminal &&
          (source === 'COMMITTED_UNPAID' || destination === 'COMMITTED_UNPAID')
            ? 'local_transfer'
            : !terminal && decision !== 'NONE'
              ? 'callback_delivery'
              : null,
      };
    }),
  );

  const positions: PooledPositionView[] = await Promise.all(
    d.providers.map(async (owner) => {
      const [shares, locked] = await Promise.all([
        coordClient.readContract({
          ...regContract,
          functionName: 'shares',
          args: [owner],
        }),
        coordClient.readContract({
          ...regContract,
          functionName: 'locked',
          args: [owner],
        }),
      ]);
      return {
        owner,
        shares: shares.toString(),
        lockedShares: locked.toString(),
        unit: 'sharesAtomic' as const,
        observation: coordObs,
      };
    }),
  );

  const active = await coordClient.readContract({
    ...coordContract,
    functionName: 'activeMatch',
    args: [d.pool.poolId],
  });
  const availability =
    blockReason ??
    (gated ? 'epoch_gated' : active !== zeroHash ? 'match_in_flight' : null);

  return {
    deploymentId: d.deploymentId,
    poolId: d.pool.poolId,
    unit: 'usdcAtomic',
    timestamp: coordBlock.timestamp.toString(),
    inventory,
    merchantBalances,
    costs: [],
    sponsorship: [],
    sponsorFunding: d.routes.map((r) => ({
      chainId: r.chainId,
      address: null,
      nativeBalance: null,
      unit: 'wei',
      state: 'unknown',
      observation: null,
    })),
    signals,
    policies,
    intents,
    positions,
    feeReserves,
    fees,
    quoteInputs: defaultQuoteInputs,
    availability,
  };
}
