import { abis } from '@reactive402/shared';
import { readAgentPreference } from './agent-preferences.js';
import {
  derivedPooledMerchant,
  pooledAbis,
  pooledMatchId,
  pooledMerchantVault,
  treasuryIntentTypedData,
  type PooledAcceptance,
  type PooledDeployment,
  type PooledTreasuryView,
  type PooledWireValue,
  type PooledMatchTerms,
  type PooledMerchant,
  type PooledRoute,
  type TreasuryIntentLimits,
} from '@reactive402/shared/pooled';
import {
  decodeAbiParameters,
  decodeFunctionData,
  isAddressEqual,
  keccak256,
  parseAbi,
  stringToHex,
  verifyTypedData,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  candidate,
  directionFor,
  emptyAmounts,
  localPricing,
  type Direction,
  type SourceRule,
} from './pooled-policy.js';
import {
  blockPosition,
  event,
  stringify,
  type PooledJournal,
  type Position,
  type ScopedLog,
} from './pooled-journal.js';

const C = pooledAbis.PooledCoordinator;
const R = pooledAbis.PooledRouter;
const V = pooledAbis.PoolVault;
const M = pooledAbis.TreasuryMandates;
const S = pooledAbis.PoolShareRegister;
const T = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function balanceOf(address) view returns (uint256)',
]);
const providerFees = parseAbi([
  'function _gasPriceCoeffPer1000() view returns (uint256)',
  'function _extraGas() view returns (uint256)',
]);
const merchantVault = parseAbi([
  'function owner() view returns (address)',
  'function token() view returns (address)',
  'function router() view returns (address)',
  'function freeBalance() view returns (uint256)',
  'function reserved() view returns (uint256)',
]);
const snapshotFields = [
  { type: 'uint256' },
  { type: 'uint256' },
  { type: 'uint256' },
] as const;
const same = isAddressEqual;
const position = ({
  chainId,
  blockNumber,
  blockHash,
  txHash,
  logIndex,
  timestamp,
}: ScopedLog): Position => ({
  chainId,
  blockNumber,
  blockHash,
  txHash,
  logIndex,
  timestamp,
});
function latestLog<T>(logs: T[], match: (row: T) => boolean) {
  for (let i = logs.length - 1; i >= 0; i--) {
    const row = logs[i]!;
    if (match(row)) return row;
  }
  return undefined;
}

export interface PooledTreasuryActions {
  enroll?(
    owner: Address,
    chainId: number,
    vault: Address,
    actionId: string,
  ): Promise<Hex>;
  reconcile(chainId: number, vault: Address, actionId: string): Promise<Hex>;
  open(
    terms: PooledMatchTerms,
    limits: TreasuryIntentLimits,
    signature: Hex,
    actionId: string,
  ): Promise<Hex>;
  collect(
    chainId: number,
    vault: Address,
    matchId: Hex,
    actionId: string,
  ): Promise<Hex>;
}

interface Balance {
  cash: bigint;
  observedCash: bigint | null;
  free: bigint;
  reserved: bigint;
  reportedFree: bigint;
  generation: bigint;
  latestChange: ScopedLog | undefined;
  latestTransfer: ScopedLog | undefined;
  observed: Position | null;
  state: 'ready' | 'stale' | 'unknown';
  direction: Direction;
}

function scope(route: PooledRoute) {
  return [
    route.token,
    route.router,
    route.poolVault,
    route.correctiveVault,
    ...route.merchantVaults.map(({ vault }) => vault),
  ];
}

export class PooledTreasury {
  readonly coord: PublicClient;
  private running = false;

  constructor(
    readonly deployment: PooledDeployment,
    readonly clients: ReadonlyMap<number, PublicClient>,
    readonly acceptance: PooledAcceptance,
    readonly journal: PooledJournal,
    readonly actions: PooledTreasuryActions,
    readonly readAccounting: () => Promise<
      Pick<PooledTreasuryView, 'costs' | 'sponsorship' | 'sponsorFunding'>
    > = async () => ({ costs: [], sponsorship: [], sponsorFunding: [] }),
    readonly agentPreferenceDirectory?: string,
  ) {
    this.coord = this.client(deployment.coordinator.chainId);
  }

  private client(chainId: number) {
    const client = this.clients.get(chainId);
    if (!client) throw new Error('Missing selected local RPC');
    return client;
  }

  private get coordinator() {
    return { abi: C, address: this.deployment.coordinator.address } as const;
  }

  private async scan() {
    const { coordinator, deploymentId, pool, operator } = this.deployment;
    const testnet = this.deployment.release === 'pooled-testnet-002';
    const coordTip = await this.journal.sync(
      this.coord,
      coordinator.chainId,
      BigInt(coordinator.startBlock),
      [
        coordinator.address,
        coordinator.mandates,
        ...(testnet ? [] : [coordinator.system]),
        pool.shareRegister,
      ],
      testnet ? 1n : 0n,
    );
    const read = { ...this.coordinator, blockNumber: coordTip.number };
    const [dep, book, mandates, admin] = await Promise.all([
      this.coord.readContract({ ...read, functionName: 'deploymentId' }),
      this.coord.readContract({
        ...read,
        functionName: 'registers',
        args: [pool.poolId],
      }),
      this.coord.readContract({ ...read, functionName: 'mandates' }),
      this.coord.readContract({ ...read, functionName: 'operator' }),
    ]);
    if (
      dep !== deploymentId ||
      !same(mandates, coordinator.mandates) ||
      !same(admin, operator) ||
      !same(book, pool.shareRegister) ||
      !same(
        await this.coord.readContract({
          ...read,
          functionName: '_SERVICE_PROVIDER',
        }),
        coordinator.system,
      )
    )
      throw new Error('Deployment registry mismatch');
    const tips = new Map([[coordinator.chainId, coordTip]]);
    for (const route of this.deployment.routes) {
      const client = this.client(route.chainId);
      const tip = await this.journal.sync(
        client,
        route.chainId,
        BigInt(route.startBlock),
        testnet
          ? scope(route).filter((address) => !same(address, route.token))
          : scope(route),
        testnet ? 1n : 0n,
      );
      tips.set(route.chainId, tip);
      const [binding, poolBinding, routerDep, routerCoord] = await Promise.all([
        this.coord.readContract({
          ...read,
          functionName: 'routes',
          args: [BigInt(route.chainId)],
        }),
        this.coord.readContract({
          ...read,
          functionName: 'poolVaults',
          args: [pool.poolId, BigInt(route.chainId)],
        }),
        client.readContract({
          abi: R,
          address: route.router,
          blockNumber: tip.number,
          functionName: 'deploymentId',
        }),
        client.readContract({
          abi: R,
          address: route.router,
          blockNumber: tip.number,
          functionName: 'coordinator',
        }),
      ]);
      if (
        !same(
          await client.readContract({
            abi: R,
            address: route.router,
            blockNumber: tip.number,
            functionName: '_SERVICE_PROVIDER',
          }),
          route.callbackProxy,
        ) ||
        !same(binding[0], route.router) ||
        !same(binding[1], route.token) ||
        !same(poolBinding, route.poolVault) ||
        routerDep !== deploymentId ||
        !same(routerCoord, coordinator.address)
      )
        throw new Error('Route registry mismatch');
    }
    return tips;
  }

  private async balances(
    route: PooledRoute,
    vault: Address,
    origins: ScopedLog[],
    coordinatorLogs: ScopedLog[],
    subject: Hex,
  ) {
    const related = (row: ScopedLog) => {
      if (same(row.emitter, route.token)) {
        const args = event(row, T, 'Transfer');
        return args && (same(args.from, vault) || same(args.to, vault));
      }
      if (same(row.emitter, route.router)) {
        const args = event(row, R, 'Evidence');
        return args && args.kind !== 0 && same(args.vault, vault);
      }
      return same(row.emitter, vault);
    };
    const latestChange = latestLog(origins, (row) => Boolean(related(row)));
    const snapshots = [];
    for (const row of coordinatorLogs) {
      const args = event(row, C, 'VaultSnapshot');
      if (
        !args ||
        args.chainId !== BigInt(route.chainId) ||
        !same(args.vault, vault)
      )
        continue;
      const matching = origins.find(
        (o) =>
          same(o.emitter, route.router) &&
          BigInt(o.blockNumber) === args.blockNumber &&
          BigInt(o.logIndex) === args.logIndex,
      );
      if (!matching) continue;
      const origin = event(matching, R, 'Evidence');
      if (
        !origin ||
        origin.kind !== 0 ||
        origin.deploymentId !== this.deployment.deploymentId ||
        !same(origin.token, route.token) ||
        !same(origin.vault, vault) ||
        origin.subject !== subject
      )
        continue;
      const [generation, cash, free] = decodeAbiParameters(
        snapshotFields,
        origin.data,
      );
      if (
        generation !== args.generation ||
        cash !== args.cash ||
        free !== args.free
      )
        continue;
      // On Lasna only the system can feed the coordinator. Match its emitted
      // origin position and values to the independently indexed router receipt.
      if (this.deployment.release === 'pooled-testnet-002') {
        snapshots.push({ cash, free, log: matching });
        continue;
      }
      const cacheKey = row.txHash + ':' + row.blockHash + ':' + row.logIndex;
      let valid = this.journal.get<boolean>('verified_snapshot', cacheKey);
      if (valid === null) {
        const relay = await this.coord.getTransaction({ hash: row.txHash });
        valid = false;
        if (relay.to && same(relay.to, this.deployment.coordinator.system)) {
          const command = decodeFunctionData({
            abi: abis.CoordinatorSystem,
            data: relay.input,
          });
          if (command.functionName === 'relay') {
            const [target, receipt] = command.args;
            valid =
              same(target, this.deployment.coordinator.address) &&
              receipt.chainId === BigInt(matching.chainId) &&
              same(receipt.contractAddress, matching.emitter) &&
              receipt.blockNumber === BigInt(matching.blockNumber) &&
              receipt.blockHash === BigInt(matching.blockHash) &&
              receipt.txHash === BigInt(matching.txHash) &&
              receipt.logIndex === BigInt(matching.logIndex) &&
              receipt.data === matching.data &&
              receipt.topic0 === BigInt(matching.topics[0]) &&
              receipt.topic1 === 0n &&
              receipt.topic2 === 0n &&
              receipt.topic3 === 0n &&
              receipt.opCode === 1n;
          }
        }
        this.journal.set('verified_snapshot', cacheKey, valid);
      }
      if (valid) snapshots.push({ cash, free, log: matching });
    }
    const latestTransfer = latestLog(
      origins,
      (row) => same(row.emitter, route.token) && Boolean(related(row)),
    );
    return { latestChange, latestTransfer, snapshots };
  }

  private async readBalance(
    route: PooledRoute,
    vault: Address,
    blockNumber: bigint,
    coordBlock: bigint,
    origins: ScopedLog[],
    coordinatorLogs: ScopedLog[],
    now: bigint,
    subject: Hex = zeroHash,
  ) {
    const pool = same(vault, route.poolVault);
    const client = this.client(route.chainId);
    const { latestChange, latestTransfer, snapshots } = await this.balances(
      route,
      vault,
      origins,
      coordinatorLogs,
      subject,
    );
    const [observed, cash, free, reserved] = await Promise.all([
      this.coord.readContract({
        ...this.coordinator,
        blockNumber: coordBlock,
        functionName: 'observation',
        args: [BigInt(route.chainId), vault],
      }),
      client.readContract({
        abi: T,
        address: route.token,
        blockNumber,
        functionName: 'balanceOf',
        args: [vault],
      }),
      client.readContract({
        abi: pool ? V : merchantVault,
        address: vault,
        blockNumber,
        functionName: 'freeBalance',
      }),
      pool
        ? 0n
        : client.readContract({
            abi: merchantVault,
            address: vault,
            blockNumber,
            functionName: 'reserved',
          }),
    ]);
    const snapshot = latestLog(
      snapshots,
      (s) =>
        BigInt(s.log.blockNumber) === observed[4] &&
        BigInt(s.log.logIndex) === observed[5],
    );
    const afterChange =
      !latestChange ||
      (snapshot &&
        (BigInt(snapshot.log.blockNumber) > BigInt(latestChange.blockNumber) ||
          (snapshot.log.blockNumber === latestChange.blockNumber &&
            snapshot.log.logIndex > latestChange.logIndex)));
    const state = !snapshot
      ? 'unknown'
      : observed[0] &&
          afterChange &&
          snapshot.cash === cash &&
          snapshot.free === free &&
          observed[1] === cash &&
          observed[2] === free &&
          BigInt(snapshot.log.timestamp) + localPricing.freshnessSeconds >= now
        ? 'ready'
        : 'stale';
    const direction = pool
      ? snapshots.reduce<Direction>(
          (d, s) => directionFor(s.free, localPricing.band, d),
          'neutral',
        )
      : 'neutral';
    return {
      cash,
      observedCash: snapshot ? observed[1] : null,
      free,
      reserved,
      reportedFree: observed[2],
      generation: observed[3],
      latestChange,
      latestTransfer,
      observed: snapshot ? position(snapshot.log) : null,
      state,
      direction,
    } satisfies Balance;
  }

  private async recordAction(
    id: string,
    data: unknown,
    perform: () => Promise<Hex>,
  ) {
    if (!this.journal.claim(id, data, Date.now())) return;
    try {
      const hash = await perform();
      this.journal.complete(id, 'mined');
      return hash;
    } catch (error) {
      this.journal.set(
        'errors',
        id,
        error instanceof Error ? error.message : String(error),
      );
      this.journal.complete(id, 'failed');
    }
  }

  private terms(
    source: PooledRoute,
    destination: PooledRoute,
    addresses: Pick<
      PooledMatchTerms,
      | 'merchantId'
      | 'participantId'
      | 'sourceVault'
      | 'destinationRecipient'
      | 'operatorRecipient'
      | 'authorizationKind'
      | 'policyRevision'
      | 'sourceOperatingFloor'
    >,
    nonce: Hex,
    gross: bigint,
    now: bigint,
    expires: bigint,
  ) {
    const { deploymentId, coordinator, pool } = this.deployment;
    const deadline =
      now + localPricing.prepareSeconds < expires
        ? now + localPricing.prepareSeconds
        : expires;
    const quoteExpiry =
      now + localPricing.quoteSeconds < deadline
        ? now + localPricing.quoteSeconds
        : deadline;
    return {
      ...addresses,
      ...emptyAmounts(),
      deploymentId,
      coordinatorChainId: BigInt(coordinator.chainId),
      coordinator: coordinator.address,
      poolId: pool.poolId,
      intentNonce: BigInt(nonce),
      sourceChainId: BigInt(source.chainId),
      sourceRouter: source.router,
      sourceToken: source.token,
      sourcePoolVault: source.poolVault,
      destinationChainId: BigInt(destination.chainId),
      destinationRouter: destination.router,
      destinationToken: destination.token,
      destinationPoolVault: destination.poolVault,
      grossDebit: gross,
      quoteExpiresAt: quoteExpiry,
      prepareDeadline: deadline,
    } satisfies PooledMatchTerms;
  }

  async synchronize(automate = true) {
    if (this.running) return;
    this.running = true;
    try {
      return await this.run(automate);
    } finally {
      this.running = false;
    }
  }

  private async reserveBudget(chainId: number, provider: Address) {
    if (this.deployment.release === 'local-v02-001')
      return localPricing.minimumNativeReserve;
    const client = this.client(chainId);
    const read = { abi: providerFees, address: provider } as const;
    const [gasPrice, coefficient, extra] = await Promise.all([
      client.getGasPrice(),
      client.readContract({ ...read, functionName: '_gasPriceCoeffPer1000' }),
      client.readContract({ ...read, functionName: '_extraGas' }),
    ]);
    // Include a snapshot and a round of pool reconciliation, plus both
    // settlement legs and allocation. Gas limits are ceilings, with a price
    // buffer for delivery after the current block.
    const lasna = chainId === this.deployment.coordinator.chainId;
    const operations = lasna ? 10n : 5n;
    const gasLimit = lasna ? 900_000n : 5_000_000n;
    const projected =
      (operations * (gasLimit + extra) * gasPrice * 2n * coefficient + 999n) /
      1000n;
    return projected > localPricing.minimumNativeReserve
      ? projected
      : localPricing.minimumNativeReserve;
  }

  private async canonicalVault(
    route: PooledRoute,
    blockNumber: bigint,
    merchant: PooledMerchant,
    vault: Address,
  ) {
    const client = this.client(route.chainId);
    const custody = { abi: merchantVault, address: vault, blockNumber };
    const router = { abi: R, address: route.router, blockNumber };
    const [binding, canonical, owner, token, source] = await Promise.all([
      client.readContract({
        ...router,
        functionName: 'merchantVault',
        args: [merchant.merchantId],
      }),
      client.readContract({
        ...router,
        functionName: 'canonicalMerchant',
        args: [vault],
      }),
      client.readContract({ ...custody, functionName: 'owner' }),
      client.readContract({ ...custody, functionName: 'token' }),
      client.readContract({ ...custody, functionName: 'router' }),
    ]);
    return (
      same(binding, vault) &&
      canonical === merchant.merchantId &&
      same(owner, merchant.owner) &&
      same(token, route.token) &&
      same(source, route.router)
    );
  }

  private async run(automate: boolean) {
    const { deployment, journal, actions } = this;
    const { coordinator, pool, routes } = deployment;
    const tips = await this.scan();
    const coordTip = tips.get(coordinator.chainId)!;
    const fixed = { blockNumber: coordTip.number };
    const now = coordTip.timestamp;
    const wall = BigInt(Math.floor(Date.now() / 1000));
    const freshness = now > wall ? now : wall;
    const logs = journal.logs(coordinator.chainId, coordinator.address);
    const originLogs = new Map(
      routes.map((route) => [route.chainId, journal.logs(route.chainId)]),
    );
    const at = (chain: number) => blockPosition(chain, tips.get(chain)!);
    const share = { abi: S, address: pool.shareRegister, ...fixed };
    const [paused, active, gated, funding, targets] = await Promise.all([
      this.coord.readContract({
        ...this.coordinator,
        ...fixed,
        functionName: 'paused',
        args: [pool.poolId],
      }),
      this.coord.readContract({
        ...this.coordinator,
        ...fixed,
        functionName: 'activeMatch',
        args: [pool.poolId],
      }),
      this.coord.readContract({ ...share, functionName: 'gated' }),
      this.coord.readContract({
        ...this.coordinator,
        ...fixed,
        functionName: 'fundingStatus',
      }),
      Promise.all(
        routes.map((_r, i) =>
          this.coord.readContract({
            ...share,
            functionName: 'targets',
            args: [BigInt(i)],
          }),
        ),
      ),
    ]);
    const balanceMap = new Map<string, Balance>();
    const lookup = (chain: number, vault: Address) =>
      balanceMap.get(chain + ':' + vault.toLowerCase())!;
    const feeRead = (
      chainId: number,
      provider: Address,
      target: Address,
      [nativeBalance, reserve, debt]: readonly [bigint, bigint, bigint],
    ) => ({
      chainId,
      provider,
      target,
      nativeBalance,
      reserve,
      debt,
      unit: 'wei' as const,
      observation: at(chainId),
    });
    const feeReserves = [
      feeRead(
        coordinator.chainId,
        coordinator.system,
        coordinator.address,
        funding,
      ),
    ];
    const floors = new Map<number, bigint>();
    const routerTargets = new Map<number, bigint>();
    const routerPauses: boolean[] = [];
    const inventory = await Promise.all(
      routes.map(async (route) => {
        const { chainId, poolVault: address } = route;
        const client = this.client(chainId);
        const blockNumber = tips.get(chainId)!.number;
        const vr = { abi: V, address, blockNumber };
        const rr = { abi: R, address: route.router, blockNumber };
        const [
          poolFunding,
          floor,
          routerPaused,
          target,
          reserved,
          exitClaims,
          operatorFeesPayable,
          pendingDeposits,
          provisionalSource,
          unsolicitedCash,
          accountedCash,
        ] = await Promise.all([
          client.readContract({ ...rr, functionName: 'fundingStatus' }),
          client.readContract({
            ...rr,
            functionName: 'inventoryFloor',
            args: [pool.poolId],
          }),
          client.readContract({
            ...rr,
            functionName: 'paused',
            args: [pool.poolId],
          }),
          client.readContract({
            ...rr,
            functionName: 'correctiveTarget',
            args: [pool.poolId],
          }),
          client.readContract({ ...vr, functionName: 'payoutReserved' }),
          client.readContract({ ...vr, functionName: 'exitClaims' }),
          client.readContract({ ...vr, functionName: 'operatorFeesPayable' }),
          client.readContract({ ...vr, functionName: 'pendingDeposits' }),
          client.readContract({ ...vr, functionName: 'provisionalSource' }),
          client.readContract({ ...vr, functionName: 'unsolicitedCash' }),
          client.readContract({ ...vr, functionName: 'accountedCash' }),
        ]);
        feeReserves.push(
          feeRead(chainId, route.callbackProxy, route.router, poolFunding),
        );
        floors.set(chainId, floor);
        routerTargets.set(chainId, target);
        routerPauses.push(routerPaused);
        await Promise.all(
          [
            address,
            route.correctiveVault,
            ...route.merchantVaults.map((v) => v.vault),
          ].map(async (vault) =>
            balanceMap.set(
              chainId + ':' + vault.toLowerCase(),
              await this.readBalance(
                route,
                vault,
                blockNumber,
                coordTip.number,
                originLogs.get(chainId)!,
                logs,
                freshness,
              ),
            ),
          ),
        );
        const b = lookup(chainId, address);
        return {
          chainId,
          token: route.token,
          vault: address,
          cash: b.cash,
          free: b.free,
          observedCash: b.observedCash,
          reportedFree: b.observed ? b.reportedFree : null,
          payoutReserved: reserved,
          exitClaims,
          operatorFeesPayable,
          pendingDeposits,
          provisionalSource,
          unsolicitedCash,
          deficit: accountedCash > b.cash ? accountedCash - b.cash : 0n,
          state: b.state,
          observation: b.observed,
          inventoryRead: at(chainId),
        };
      }),
    );
    feeReserves.sort((a, b) => a.chainId - b.chainId);
    const budgets = await Promise.all(
      feeReserves.map(({ chainId, provider }) =>
        this.reserveBudget(chainId, provider).catch(() => null),
      ),
    );
    const unavailable =
      paused || routerPauses.some(Boolean)
        ? 'treasury_paused'
        : active !== zeroHash
          ? 'pool_busy'
          : gated
            ? 'epoch_gated'
            : targets.some((t) => t !== localPricing.band.target) ||
                [...routerTargets.values()].some(
                  (t) => t !== localPricing.band.target,
                )
              ? 'target_band_revision_mismatch'
              : feeReserves.some(
                    ({ reserve, debt }, index) =>
                      debt > 0n ||
                      budgets[index] == null ||
                      reserve < budgets[index]!,
                  )
                ? 'native_funding'
                : inventory.some((i) => i.deficit > 0n)
                  ? 'pool_deficit'
                  : null;
    const testnet = deployment.release === 'pooled-testnet-002';
    if (automate && !unavailable && !testnet)
      for (const route of routes)
        for (const vault of [
          route.poolVault,
          route.correctiveVault,
          ...route.merchantVaults.map((v) => v.vault),
        ]) {
          const b = lookup(route.chainId, vault);
          if (b.state === 'ready') continue;
          const change = b.latestChange;
          const age = b.observed
            ? freshness - BigInt(b.observed.timestamp)
            : null;
          const freshnessWindow =
            age !== null && age >= localPricing.freshnessSeconds
              ? freshness / localPricing.freshnessSeconds
              : 'change';
          const key = [
            'snapshot',
            route.chainId,
            vault,
            change?.txHash ?? 'baseline',
            change?.logIndex ?? 0,
            freshnessWindow,
          ].join(':');
          if (
            await this.recordAction(
              key,
              { chainId: route.chainId, vault },
              () => actions.reconcile(route.chainId, vault, key),
            )
          )
            break;
        }

    const signals = routes.map((route, index) => {
      const b = lookup(route.chainId, route.poolVault);
      return {
        chainId: route.chainId,
        direction: b.observed ? b.direction : null,
        revision: localPricing.revision,
        ...localPricing.band,
        target: targets[index]!,
        state: b.state,
        observation: b.observed,
      };
    });
    const intents = await this.intents(logs, coordTip.number, now, automate);
    const policies = [];
    const mandateLogs = journal.logs(coordinator.chainId, coordinator.mandates);
    const configured = new Set(
      mandateLogs.flatMap((l) => {
        const update = event(l, M, 'PolicyUpdated');
        return update ? [update.merchantId] : [];
      }),
    );
    const merchants = new Map(
      deployment.merchants.map((m) => [m.merchantId, m]),
    );
    const dynamic = new Map<Hex, Map<number, Address>>();
    for (const route of routes)
      for (const log of originLogs.get(route.chainId)!) {
        if (!same(log.emitter, route.router)) continue;
        const created = event(log, R, 'MerchantVaultCreated');
        if (!created || !configured.has(created.merchantId)) continue;
        const merchant = derivedPooledMerchant(
          deployment.deploymentId,
          created.owner,
        );
        if (merchant.merchantId !== created.merchantId) continue;
        if (
          merchants.has(created.merchantId) &&
          !dynamic.has(created.merchantId)
        )
          continue;
        merchants.set(merchant.merchantId, merchant);
        const vaults =
          dynamic.get(merchant.merchantId) ?? new Map<number, Address>();
        vaults.set(route.chainId, created.vault);
        dynamic.set(merchant.merchantId, vaults);
      }
    let acted = false;
    const dynamicBalances: {
      merchantId: Hex;
      route: PooledRoute;
      vault: Address;
      balance: Balance;
    }[] = [];
    for (const merchant of merchants.values()) {
      const vaults = dynamic.get(merchant.merchantId);
      const m = { abi: M, address: coordinator.mandates, ...fixed };
      const revision = await this.coord.readContract({
        ...m,
        functionName: 'revision',
        args: [merchant.merchantId],
      });
      const policy = latestLog(mandateLogs, (l) => {
        const e = event(l, M, 'PolicyUpdated');
        return e?.merchantId === merchant.merchantId && e.revision === revision;
      });
      const endpoint = await this.acceptance
        .published(merchant.merchantId)
        .catch(() => null);
      const agentPreference =
        vaults && revision > 0n && this.agentPreferenceDirectory
          ? await readAgentPreference(
              this.agentPreferenceDirectory,
              deployment,
              merchant,
              revision,
              freshness,
            ).catch(() => null)
          : null;
      const preference = agentPreference ?? endpoint?.document.treasury;
      const options =
        preference?.policyRevision === revision.toString() ? preference : null;
      const rules = await Promise.all(
        routes.map(async (route) => {
          const [r, data] = await this.coord.readContract({
            ...m,
            functionName: 'sourceRule',
            args: [merchant.merchantId, BigInt(route.chainId)],
          });
          return r === revision && revision > 0n ? data : null;
        }),
      );
      const sources = rules.filter((r) => r !== null);
      const evaluations = [];
      for (const [i, source] of routes.entries()) {
        const rule = rules[i];
        if (!rule) continue;
        let reason: string | null = null;
        if (vaults) {
          const vault = vaults.get(source.chainId);
          const block = tips.get(source.chainId)!;
          if (
            !vault ||
            !same(rule.sourceVault, vault) ||
            !(await this.canonicalVault(
              source,
              block.number,
              merchant,
              vault,
            ).catch(() => false))
          ) {
            evaluations.push({
              sourceChainId: source.chainId,
              reason: 'unmatched_mandate',
              observation: null,
            });
            continue;
          }
          const balance = await this.readBalance(
            source,
            vault,
            block.number,
            coordTip.number,
            originLogs.get(source.chainId)!,
            logs,
            freshness,
            merchant.merchantId,
          );
          balanceMap.set(source.chainId + ':' + vault.toLowerCase(), balance);
          dynamicBalances.push({
            merchantId: merchant.merchantId,
            route: source,
            vault,
            balance,
          });
          const binding = await this.coord.readContract({
            ...this.coordinator,
            ...fixed,
            functionName: 'merchantVaults',
            args: [merchant.merchantId, BigInt(source.chainId)],
          });
          const destination = routes.find(
            (target) =>
              BigInt(target.chainId) === rule.destinationChainId &&
              target.chainId !== source.chainId,
          );
          if (!options) reason = 'merchant_preferences_unavailable';
          else if (rule.expiresAt <= freshness) reason = 'mandate_expired';
          else if (
            !options.destinationsInPreferenceOrder.includes(
              Number(rule.destinationChainId),
            ) ||
            rule.poolId !== pool.poolId ||
            !same(rule.operatorRecipient, deployment.operator)
          )
            reason = 'unmatched_mandate';
          else if (
            options.allowRetainLocally &&
            options.destinationsInPreferenceOrder.includes(source.chainId)
          )
            reason = 'retained_locally';
          else if (unavailable)
            reason =
              unavailable === 'pool_busy' || unavailable === 'epoch_gated'
                ? 'enrollment_capacity'
                : unavailable;
          else if (
            balance.cash < rule.accumulationThreshold ||
            balance.free < rule.grossLot + rule.operatingFloor
          )
            reason = 'source_below_threshold_or_floor';
          else if (binding !== zeroAddress && !same(binding, vault))
            reason = 'unmatched_mandate';
          else if (
            !destination ||
            lookup(destination.chainId, destination.poolVault).free <
              rule.minimumNet + floors.get(destination.chainId)!
          )
            reason = 'enrollment_capacity';
          else if (binding === zeroAddress || balance.state !== 'ready') {
            reason =
              binding === zeroAddress
                ? 'enrollment_pending'
                : 'source_observation_unavailable';
            if (automate && !acted && actions.enroll) {
              const id =
                binding === zeroAddress
                  ? [
                      'enroll',
                      source.chainId,
                      vault,
                      revision,
                      freshness / localPricing.freshnessSeconds,
                    ].join(':')
                  : [
                      'merchant-snapshot',
                      source.chainId,
                      vault,
                      revision,
                      freshness / localPricing.freshnessSeconds,
                    ].join(':');
              const cooldown = journal.get<string>(
                'merchant_snapshot_at',
                source.chainId + ':' + vault,
              );
              if (
                binding === zeroAddress ||
                cooldown === null ||
                BigInt(cooldown) + localPricing.freshnessSeconds <= freshness
              ) {
                const enroll = actions.enroll;
                const submitted = await this.recordAction(
                  id,
                  { chainId: source.chainId, vault },
                  () =>
                    binding === zeroAddress
                      ? enroll(merchant.owner, source.chainId, vault, id)
                      : actions.reconcile(source.chainId, vault, id),
                );
                if (submitted) {
                  journal.set(
                    'merchant_snapshot_at',
                    source.chainId + ':' + vault,
                    freshness,
                  );
                  acted = true;
                }
              }
            }
          }
          if (testnet && !reason && destination) {
            const stale = [source, destination].find(
              ({ chainId, poolVault }) =>
                lookup(chainId, poolVault).state !== 'ready',
            );
            if (stale) {
              reason = 'pool_observation_unavailable';
              if (automate && !acted) {
                const { chainId, poolVault } = stale;
                const id = [
                  'pool-snapshot',
                  chainId,
                  poolVault,
                  freshness / localPricing.freshnessSeconds,
                ].join(':');
                acted = Boolean(
                  await this.recordAction(
                    id,
                    { chainId, vault: poolVault },
                    () => actions.reconcile(chainId, poolVault, id),
                  ),
                );
              }
            }
          }
        }
        const result = reason
          ? { reason, observation: null }
          : (agentPreference || endpoint) && (!preference || options)
            ? this.evaluate(
                source,
                rule,
                revision,
                merchant,
                options,
                lookup,
                floors,
                freshness,
                unavailable,
              )
            : { reason: 'merchant_preferences_unavailable', observation: null };
        evaluations.push({ sourceChainId: source.chainId, ...result });
        if (!automate || acted || !('quote' in result)) continue;
        const { terms, limits } = result.quote;
        const id = 'standing:' + terms.intentNonce.toString();
        const submitted = await this.recordAction(
          id,
          {
            matchId: pooledMatchId(terms),
            terms,
            limits,
          },
          () => actions.open(terms, limits, '0x', id),
        );
        if (submitted) acted = true;
      }
      const mode: PooledTreasuryView['policies'][number]['mode'] =
        !sources.length
          ? 'paused'
          : (options?.destinationsInPreferenceOrder.length ?? sources.length) >
              1
            ? 'flexible'
            : 'strict';
      policies.push({
        merchantId: merchant.merchantId,
        revision,
        mode,
        destinationsInPreferenceOrder:
          options?.destinationsInPreferenceOrder ??
          sources.map((r) => Number(r.destinationChainId)),
        allowRetainLocally: options?.allowRetainLocally ?? false,
        sources,
        evaluations,
        observation: policy ? position(policy) : null,
      });
    }
    const merchantBalances = [
      ...deployment.merchants.flatMap(({ merchantId }) =>
        routes.map((route) => {
          const vault = pooledMerchantVault(route, merchantId);
          return {
            merchantId,
            route,
            vault,
            balance: lookup(route.chainId, vault),
          };
        }),
      ),
      ...dynamicBalances,
    ].map(({ merchantId, route: { chainId, token }, vault, balance }) => ({
      merchantId,
      chainId,
      vault,
      token,
      cash: balance.cash,
      free: balance.free,
      reserved: balance.reserved,
      observedCash: balance.observedCash,
      reportedFree: balance.observed ? balance.reportedFree : null,
      state: balance.state,
      observation: balance.observed,
      inventoryRead: at(chainId),
    }));
    const positions = await Promise.all(
      deployment.providers.map(async (owner) => {
        const [shares, lockedShares] = await Promise.all([
          this.coord.readContract({
            ...share,
            functionName: 'shares',
            args: [owner],
          }),
          this.coord.readContract({
            ...share,
            functionName: 'locked',
            args: [owner],
          }),
        ]);
        return {
          owner,
          shares,
          lockedShares,
          unit: 'sharesAtomic' as const,
          observation: at(coordinator.chainId),
        };
      }),
    );
    const fees = this.fees(originLogs);
    const accounting = await this.readAccounting();
    const view = {
      deploymentId: deployment.deploymentId,
      poolId: pool.poolId,
      unit: 'usdcAtomic' as const,
      timestamp: now,
      inventory,
      signals,
      policies,
      intents,
      positions,
      feeReserves,
      fees,
      merchantBalances,
      ...accounting,
      quoteInputs: localPricing,
      availability: unavailable,
    };
    const dto: PooledTreasuryView = JSON.parse(
      stringify(view),
    ) as PooledWireValue<typeof view>;
    journal.set('view', 'latest', dto);
    return {
      view,
      lookup,
      floors,
      targets,
      routerTargets,
      now,
      freshness,
      unavailable,
    };
  }

  private evaluate(
    source: PooledRoute,
    rule: SourceRule,
    revision: bigint,
    merchant: PooledDeployment['merchants'][number],
    preference: {
      destinationsInPreferenceOrder: number[];
      allowRetainLocally: boolean;
    } | null,
    get: (chain: number, vault: Address) => Balance,
    floors: Map<number, bigint>,
    now: bigint,
    unavailable: string | null,
  ) {
    const destination = this.deployment.routes.find(
      (r) => BigInt(r.chainId) === rule.destinationChainId,
    );
    const known = source.merchantVaults.find(
      ({ merchantId }) => merchantId === merchant.merchantId,
    );
    const sourceBalance =
      known && !same(known.vault, rule.sourceVault)
        ? undefined
        : get(source.chainId, rule.sourceVault);
    const observation = sourceBalance?.observed ?? null;
    if (
      !sourceBalance ||
      !destination ||
      rule.poolId !== this.deployment.pool.poolId ||
      !same(rule.operatorRecipient, this.deployment.operator)
    )
      return { reason: 'unmatched_mandate', observation };
    if (rule.expiresAt <= now)
      return { reason: 'mandate_expired', observation };
    if (
      sourceBalance.free < rule.grossLot + rule.operatingFloor ||
      sourceBalance.cash < rule.accumulationThreshold
    )
      return { reason: 'source_below_threshold_or_floor', observation };
    if (sourceBalance.state !== 'ready')
      return { reason: 'source_observation_unavailable', observation };
    const authorized = preference?.destinationsInPreferenceOrder ?? [
      destination.chainId,
    ];
    if (
      preference?.allowRetainLocally &&
      authorized.includes(source.chainId) &&
      rule.grossLot >= rule.minimumNet
    )
      return {
        reason: 'retained_locally',
        destinationChainId: source.chainId,
        netCredit: rule.grossLot,
        observation,
      };
    if (!authorized.includes(destination.chainId))
      return { reason: 'destination_not_authorized', observation };
    if (unavailable) return { reason: unavailable, observation };
    const sourcePool = get(source.chainId, source.poolVault);
    const destPool = get(destination.chainId, destination.poolVault);
    if (sourcePool.state !== 'ready' || destPool.state !== 'ready')
      return { reason: 'pool_observation_unavailable', observation };
    const limits = {
      grossDebitCap: rule.grossLot,
      minimumNetPayout: rule.minimumNet,
      maximumTotalFee: rule.maximumFee,
      expiresAt: rule.expiresAt,
    };
    // Token/economic event identity drives work, not block height or periodic read timestamps.
    // Updated liquidity, policy or funding can unblock an earlier decision.
    const nonce = keccak256(
      stringToHex(
        [
          this.deployment.deploymentId,
          merchant.merchantId,
          revision,
          source.chainId,
          destination.chainId,
          sourceBalance.latestTransfer?.txHash ?? 'balance',
          sourceBalance.latestTransfer?.logIndex ?? 0,
          sourceBalance.free,
          sourcePool.free,
          destPool.free,
          sourcePool.direction,
          destPool.direction,
        ].join(':'),
      ),
    );
    const priced = candidate(
      this.terms(
        source,
        destination,
        {
          merchantId: merchant.merchantId,
          participantId: merchant.participantId,
          sourceVault: rule.sourceVault,
          destinationRecipient: rule.destinationRecipient,
          operatorRecipient: rule.operatorRecipient,
          authorizationKind: 1,
          policyRevision: revision,
          sourceOperatingFloor: rule.operatingFloor,
        },
        nonce,
        rule.grossLot,
        now,
        rule.expiresAt,
      ),
      limits,
      sourcePool.direction,
      destPool.direction,
      destPool.free,
      floors.get(destination.chainId)!,
    );
    return { ...priced, observation };
  }

  private async intents(
    logs: ScopedLog[],
    blockNumber: bigint,
    now: bigint,
    automate: boolean,
  ) {
    const decisions = ['NONE', 'COMMIT', 'CANCEL'] as const;
    const states = [
      'UNKNOWN',
      'PREPARED',
      'REJECTED',
      'CANCELLED',
      'COMMITTED_UNPAID',
      'PAID',
    ] as const;
    return Promise.all(
      logs.flatMap((row) => {
        const opened = event(row, C, 'MatchOpened');
        if (
          !opened ||
          opened.terms.deploymentId !== this.deployment.deploymentId ||
          opened.terms.poolId !== this.deployment.pool.poolId
        )
          return [];
        return [
          (async () => {
            const [decision, source, destination, allocated, terminal] =
              await this.coord.readContract({
                ...this.coordinator,
                blockNumber,
                functionName: 'matchStatus',
                args: [opened.matchId],
              });
            const { terms, matchId } = opened;
            const observation = latestLog(
              logs,
              (log) =>
                event(log, C, 'MatchFinalized')?.matchId === matchId ||
                event(log, C, 'LegObserved')?.matchId === matchId ||
                event(log, C, 'DecisionRecorded')?.matchId === matchId,
            );
            const status = terminal
              ? decision === 1
                ? 'COMPLETED'
                : 'CANCELLED'
              : decision === 1
                ? source === 5 && destination === 5
                  ? 'FINALIZING'
                  : 'COMMITTED'
                : decision === 2
                  ? 'CANCELLING'
                  : 'PREPARING';
            if (
              automate &&
              allocated &&
              terminal &&
              decision === 1 &&
              terms.operatorFee > 0n
            ) {
              const client = this.client(Number(terms.sourceChainId));
              const [feeId, recipient, amount] = await client.readContract({
                abi: V,
                address: terms.sourcePoolVault,
                functionName: 'fees',
                args: [matchId],
              });
              if (
                same(recipient, terms.operatorRecipient) &&
                amount === terms.operatorFee &&
                feeId === matchId
              )
                await this.recordAction('fee:' + matchId, { matchId }, () =>
                  this.actions.collect(
                    Number(terms.sourceChainId),
                    terms.sourcePoolVault,
                    matchId,
                    'fee:' + matchId,
                  ),
                );
            }
            return {
              matchId,
              terms,
              decision: decisions[decision] ?? 'UNKNOWN',
              status,
              source: states[source] ?? 'UNKNOWN',
              destination: states[destination] ?? 'UNKNOWN',
              allocated,
              observation: position(observation ?? row),
              recovery: terminal
                ? null
                : source === 4 || destination === 4
                  ? 'local_transfer'
                  : decision === 0
                    ? now >= terms.prepareDeadline
                      ? 'expire_preparation'
                      : 'none_until_prepare_deadline'
                    : allocated
                      ? 'missing_receipt'
                      : 'observe_before_redelivery',
            };
          })(),
        ];
      }),
    );
  }

  private fees(origins: Map<number, ScopedLog[]>) {
    return this.deployment.routes.flatMap(({ chainId, poolVault, router }) =>
      origins.get(chainId)!.flatMap((row) => {
        const allocation =
          same(row.emitter, router) && event(row, R, 'SourceAllocated');
        if (
          allocation &&
          allocation.poolId === this.deployment.pool.poolId &&
          same(allocation.sourcePoolVault, poolVault)
        )
          return [
            {
              kind: 'allocated' as 'allocated' | 'collected',
              chainId,
              matchId: allocation.matchId,
              recipient: allocation.recipient,
              gross: allocation.gross as bigint | null,
              operatorFee: allocation.operatorFee,
              poolFee: allocation.poolFee as bigint | null,
              observation: position(row),
            },
          ];
        const paid =
          same(row.emitter, poolVault) && event(row, V, 'FeeCollected');
        return paid
          ? [
              {
                kind: 'collected' as const,
                chainId,
                matchId: paid.id,
                recipient: paid.recipient,
                gross: null,
                operatorFee: paid.amount,
                poolFee: null,
                observation: position(row),
              },
            ]
          : [];
      }),
    );
  }

  async quoteCorrective(input: {
    sourceChainId: number;
    amount: bigint;
    minimumNet: bigint;
    maximumFee: bigint;
    nonce: Hex;
  }) {
    const current = await this.synchronize(false);
    if (!current) return { reason: 'reconciliation_in_progress' } as const;
    const {
      view,
      lookup,
      floors,
      targets,
      routerTargets,
      freshness: now,
      unavailable,
    } = current;
    if (unavailable) return { reason: unavailable } as const;
    const { routes, correctiveParticipant } = this.deployment;
    const side = routes.findIndex((r) => r.chainId === input.sourceChainId);
    const source = routes[side],
      destination = routes[1 - side];
    if (
      !source ||
      !destination ||
      input.nonce === zeroHash ||
      input.amount <= 0n ||
      input.minimumNet <= 0n ||
      input.maximumFee < 0n
    )
      return { reason: 'invalid_corrective_request' } as const;
    const custody = lookup(source.chainId, source.correctiveVault);
    const sourcePool = lookup(source.chainId, source.poolVault);
    const destPool = lookup(destination.chainId, destination.poolVault);
    if ([custody, sourcePool, destPool].some((b) => b.state !== 'ready'))
      return { reason: 'stale_inventory' } as const;
    if (custody.free < input.amount)
      return { reason: 'corrective_vault_insufficient' } as const;
    if (
      sourcePool.free >= targets[side]! ||
      destPool.free <= targets[1 - side]!
    )
      return { reason: 'direction_does_not_improve_inventory' } as const;
    const expiresAt = now + localPricing.prepareSeconds;
    const limits = {
      grossDebitCap: input.amount,
      minimumNetPayout: input.minimumNet,
      maximumTotalFee: input.maximumFee,
      expiresAt,
    };
    const terms = this.terms(
      source,
      destination,
      {
        merchantId: zeroHash,
        participantId: correctiveParticipant.participantId,
        authorizationKind: 2,
        policyRevision: 0n,
        sourceVault: source.correctiveVault,
        destinationRecipient: correctiveParticipant.owner,
        operatorRecipient: this.deployment.operator,
        sourceOperatingFloor: 0n,
      },
      input.nonce,
      input.amount,
      now,
      expiresAt,
    );
    const priced = candidate(
      terms,
      limits,
      sourcePool.direction,
      destPool.direction,
      destPool.free,
      floors.get(destination.chainId)!,
    );
    if (!('quote' in priced)) return priced;
    if (
      sourcePool.free + input.amount - priced.quote.terms.operatorFee >
        targets[side]! ||
      sourcePool.free + input.amount - priced.quote.terms.operatorFee >
        routerTargets.get(source.chainId)! ||
      destPool.free < targets[1 - side]! + priced.quote.terms.netCredit ||
      destPool.free <
        routerTargets.get(destination.chainId)! + priced.quote.terms.netCredit
    )
      return { reason: 'outside_corrective_targets' } as const;
    this.journal.set(
      'corrective',
      priced.quote.terms.authorizationDigest,
      priced.quote,
    );
    return { ...priced, signals: view.signals };
  }

  async submitCorrective(id: Hex, signature: Hex) {
    type Quote = {
      terms: {
        [K in keyof PooledMatchTerms]: PooledMatchTerms[K] extends bigint
          ? string
          : PooledMatchTerms[K];
      };
      limits: Record<keyof TreasuryIntentLimits, string>;
    };
    const quote = this.journal.get<Quote>('corrective', id);
    if (!quote) return { reason: 'quote_unknown' } as const;
    const from = quote.terms;
    const terms: PooledMatchTerms = {
      ...from,
      coordinatorChainId: BigInt(from.coordinatorChainId),
      intentNonce: BigInt(from.intentNonce),
      policyRevision: BigInt(from.policyRevision),
      sourceChainId: BigInt(from.sourceChainId),
      sourceOperatingFloor: BigInt(from.sourceOperatingFloor),
      destinationChainId: BigInt(from.destinationChainId),
      grossDebit: BigInt(from.grossDebit),
      netCredit: BigInt(from.netCredit),
      operatorFee: BigInt(from.operatorFee),
      poolFee: BigInt(from.poolFee),
      quoteExpiresAt: BigInt(from.quoteExpiresAt),
      prepareDeadline: BigInt(from.prepareDeadline),
    };
    const limits = {
      grossDebitCap: BigInt(quote.limits.grossDebitCap),
      minimumNetPayout: BigInt(quote.limits.minimumNetPayout),
      maximumTotalFee: BigInt(quote.limits.maximumTotalFee),
      expiresAt: BigInt(quote.limits.expiresAt),
    };
    const previous = this.journal.get<Hex>('corrective_submitted', id);
    if (previous)
      return { transaction: previous, matchId: pooledMatchId(terms) };
    const current = await this.synchronize(false);
    if (!current) return { reason: 'reconciliation_in_progress' } as const;
    const {
      freshness: now,
      unavailable,
      lookup,
      floors,
      targets,
      routerTargets,
    } = current;
    if (now >= terms.quoteExpiresAt)
      return { reason: 'quote_expired' } as const;
    if (
      !(await verifyTypedData({
        ...treasuryIntentTypedData(terms, limits),
        address: this.deployment.correctiveParticipant.owner,
        signature,
      }).catch(() => false))
    )
      return { reason: 'corrective_signature_invalid' } as const;
    if (unavailable) return { reason: unavailable } as const;
    const source = Number(terms.sourceChainId);
    const destination = Number(terms.destinationChainId);
    const a = lookup(source, terms.sourcePoolVault);
    const b = lookup(destination, terms.destinationPoolVault);
    const custody = lookup(source, terms.sourceVault);
    if ([a, b, custody].some((side) => side.state !== 'ready'))
      return { reason: 'stale_inventory' } as const;
    const side = this.deployment.routes.findIndex((r) => r.chainId === source);
    const afterSource = a.free + terms.grossDebit - terms.operatorFee;
    const afterDestination = b.free - terms.netCredit;
    if (
      custody.free < terms.grossDebit ||
      b.free < terms.netCredit + floors.get(destination)! ||
      afterSource > targets[side]! ||
      afterSource > routerTargets.get(source)! ||
      afterDestination < targets[1 - side]! ||
      afterDestination < routerTargets.get(destination)!
    )
      return { reason: 'corrective_conditions_changed' } as const;
    const transaction = await this.recordAction('corrective:' + id, quote, () =>
      this.actions.open(terms, limits, signature, 'corrective:' + id),
    );
    if (!transaction) return { reason: 'submission_unavailable' } as const;
    this.journal.set('corrective_submitted', id, transaction);
    return { transaction, matchId: pooledMatchId(terms) };
  }
}
