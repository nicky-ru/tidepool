import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledAbis,
  type MerchantEndpoint,
  type PooledAcceptance,
  type PooledDeployment,
  type PooledRoute,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  isAddressEqual,
  isHash,
  maxUint256,
  parseAbi,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  agentPreferenceMessage,
  FileAgentPreferenceStore,
  type AgentPreferenceStore,
} from './agent-preferences.js';
import type { EndpointStore } from './pooled-endpoints.js';
import type { SourceRule } from './pooled-policy.js';
import { agentJobStatus } from './agent-status.js';
import { previewAgentFunding } from './agent-funding.js';

export interface AgentRequest {
  owner: Address;
  floor: string;
  trigger: string;
  lot: string;
  maximumFee: string;
  validityHours: number;
  sourceChainId?: number;
  destinationChainId?: number;
  destinationRecipient?: Address;
  deposit?: { chainId: number; amount: string; minimumShares: string };
}

type TxStep = 'vault' | 'policy' | 'approve' | 'deposit';
export type AgentAction =
  | {
      kind: 'transaction';
      step: TxStep;
      chainId: number;
      to: Address;
      data: Hex;
      value: '0';
    }
  | { kind: 'signature'; step: 'preferences' | 'endpoint'; message: string }
  | { kind: 'complete' };

export interface AgentPlan {
  funding?: Awaited<ReturnType<typeof previewAgentFunding>>;
  deploymentId: Hex;
  merchantId: Hex;
  request: AgentRequest;
  sourceChainId: number;
  destinationChainId: number;
  expectedRevision: string;
  expiresAt: string;
  sourceVault: Address | null;
  policyRevision: string | null;
  preferencesPublished: boolean;
  endpointPublished?: boolean;
  endpointRevision?: string;
  endpointIssuedAt?: string;
  endpointAcceptedChainIds?: number[];
  depositId: Hex | null;
  receipts: Partial<Record<TxStep, Hex>>;
  previewBlocks: Record<string, string>;
}

export class AgentActionError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new AgentActionError(400, message);
}
function conflict(message: string): never {
  throw new AgentActionError(409, message);
}
const same = isAddressEqual;
function atomic(input: unknown) {
  return (
    typeof input === 'string' &&
    /^(0|[1-9]\d{0,77})$/.test(input) &&
    BigInt(input) <= maxUint256
  );
}
function onlyKeys(value: unknown, allowed: string[]) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

export function parseAgentRequest(
  input: unknown,
  chains: number[],
): AgentRequest {
  const r = input as AgentRequest;
  if (
    !onlyKeys(r, [
      'owner',
      'floor',
      'trigger',
      'lot',
      'maximumFee',
      'validityHours',
      'sourceChainId',
      'destinationChainId',
      'destinationRecipient',
      'deposit',
    ]) ||
    !isAddress(r.owner) ||
    same(r.owner, zeroAddress) ||
    ![r.floor, r.trigger, r.lot, r.maximumFee].every(atomic) ||
    BigInt(r.lot) === 0n ||
    BigInt(r.trigger) < BigInt(r.lot) ||
    BigInt(r.floor) + BigInt(r.lot) > maxUint256 ||
    BigInt(r.maximumFee) >= BigInt(r.lot) ||
    !Number.isInteger(r.validityHours) ||
    r.validityHours < 1 ||
    r.validityHours > 72
  )
    invalid('Invalid owner or Sweep bounds');
  if (
    (r.sourceChainId !== undefined &&
      (!Number.isInteger(r.sourceChainId) ||
        !chains.includes(r.sourceChainId))) ||
    (r.destinationChainId !== undefined &&
      (!Number.isInteger(r.destinationChainId) ||
        !chains.includes(r.destinationChainId)))
  )
    invalid('Invalid Sweep corridor');
  const effectiveSource = r.sourceChainId ?? chains[0];
  const effectiveDestination = r.destinationChainId ?? chains[1];
  if (
    effectiveSource === undefined ||
    effectiveDestination === undefined ||
    effectiveSource === effectiveDestination
  )
    invalid('Invalid Sweep corridor');
  if (
    r.destinationRecipient !== undefined &&
    (!isAddress(r.destinationRecipient) ||
      same(r.destinationRecipient, zeroAddress))
  )
    invalid('Invalid destination recipient');
  if (r.deposit !== undefined) {
    const lp = r.deposit;
    if (
      !onlyKeys(lp, ['chainId', 'amount', 'minimumShares']) ||
      !chains.includes(lp.chainId) ||
      !atomic(lp.amount) ||
      BigInt(lp.amount) === 0n ||
      !atomic(lp.minimumShares) ||
      BigInt(lp.minimumShares) === 0n
    )
      invalid('Invalid pool deposit terms');
  }
  return {
    ...r,
    owner: getAddress(r.owner),
    ...(r.destinationRecipient !== undefined
      ? { destinationRecipient: getAddress(r.destinationRecipient) }
      : {}),
  };
}

export function resolveAgentRequestRoutes(
  deployment: PooledDeployment,
  request: Pick<
    AgentRequest,
    'owner' | 'sourceChainId' | 'destinationChainId' | 'destinationRecipient'
  >,
) {
  const sourceChainId = request.sourceChainId ?? deployment.routes[0]?.chainId;
  const destinationChainId =
    request.destinationChainId ?? deployment.routes[1]?.chainId;
  const sourceRoute = deployment.routes.find(
    (r) => r.chainId === sourceChainId,
  );
  const destinationRoute = deployment.routes.find(
    (r) => r.chainId === destinationChainId,
  );
  if (
    !sourceRoute ||
    !destinationRoute ||
    sourceRoute.chainId === destinationRoute.chainId
  )
    invalid('Invalid Sweep corridor');
  const destinationRecipient = getAddress(
    request.destinationRecipient ?? request.owner,
  );
  if (same(destinationRecipient, zeroAddress))
    invalid('Invalid destination recipient');
  return { sourceRoute, destinationRoute, destinationRecipient };
}

const R = pooledAbis.PooledRouter;
const C = pooledAbis.PooledCoordinator;
const M = pooledAbis.TreasuryMandates;
const V = pooledAbis.PoolVault;
const vaultAbi = parseAbi([
  'function owner() view returns (address)',
  'function token() view returns (address)',
  'function router() view returns (address)',
]);

function transaction(
  step: TxStep,
  chainId: number,
  to: Address,
  data: Hex,
): AgentAction {
  return { kind: 'transaction', step, chainId, to, data, value: '0' };
}

export class AgentActions {
  readonly preferences: AgentPreferenceStore;
  status(plan: AgentPlan) {
    return agentJobStatus(plan, this.deployment, this.clients);
  }
  constructor(
    readonly deployment: PooledDeployment,
    readonly clients: ReadonlyMap<number, PublicClient>,
    preferences: string | AgentPreferenceStore,
    readonly endpointStore?: EndpointStore,
    readonly acceptance?: Pick<PooledAcceptance, 'configuration'>,
  ) {
    this.preferences =
      typeof preferences === 'string'
        ? new FileAgentPreferenceStore(preferences)
        : preferences;
  }

  private client(chainId: number) {
    const client = this.clients.get(chainId);
    if (!client) throw new AgentActionError(503, 'Missing agent route RPC');
    return client;
  }

  private async checkRoute(route: PooledRoute) {
    const { coordinator, pool, deploymentId } = this.deployment;
    const client = this.client(route.chainId);
    const router = { abi: R, address: route.router };
    const [id, token, coordinatorAddress, coordChain, poolVault] =
      await Promise.all([
        client.readContract({ ...router, functionName: 'deploymentId' }),
        client.readContract({ ...router, functionName: 'token' }),
        client.readContract({ ...router, functionName: 'coordinator' }),
        client.readContract({ ...router, functionName: 'coordinatorChainId' }),
        client.readContract({
          ...router,
          functionName: 'poolVault',
          args: [pool.poolId],
        }),
      ]);
    if (
      id !== deploymentId ||
      !same(token, route.token) ||
      !same(coordinatorAddress, coordinator.address) ||
      coordChain !== BigInt(coordinator.chainId) ||
      !same(poolVault, route.poolVault)
    )
      conflict('Route registry mismatch');
  }

  private async canonicalVault(
    merchantId: Hex,
    owner: Address,
    sourceChainId?: number,
  ) {
    const route =
      sourceChainId !== undefined
        ? this.deployment.routes.find((r) => r.chainId === sourceChainId)
        : this.deployment.routes[0];
    if (!route) invalid('Unsupported source chain');
    const client = this.client(route.chainId);
    const router = { abi: R, address: route.router };
    const vault = await client.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [merchantId],
    });
    if (same(vault, zeroAddress)) return null;
    const custody = { abi: vaultAbi, address: vault };
    const [canonical, actualOwner, actualRouter, actualToken] =
      await Promise.all([
        client.readContract({
          ...router,
          functionName: 'canonicalMerchant',
          args: [vault],
        }),
        client.readContract({ ...custody, functionName: 'owner' }),
        client.readContract({ ...custody, functionName: 'router' }),
        client.readContract({ ...custody, functionName: 'token' }),
      ]);
    if (
      canonical !== merchantId ||
      !same(actualOwner, owner) ||
      !same(actualRouter, route.router) ||
      !same(actualToken, route.token)
    )
      conflict('Source vault binding mismatch');
    return vault;
  }

  private async policy(merchant: Hex) {
    const { coordinator, routes } = this.deployment;
    const coord = this.client(coordinator.chainId);
    const block = await coord.getBlock();
    const mandates = {
      abi: M,
      address: coordinator.mandates,
      blockNumber: block.number,
    };
    const [revision, rules] = await Promise.all([
      coord.readContract({
        ...mandates,
        functionName: 'revision',
        args: [merchant],
      }),
      Promise.all(
        routes.map((route) =>
          coord.readContract({
            ...mandates,
            functionName: 'sourceRule',
            args: [merchant, BigInt(route.chainId)],
          }),
        ),
      ),
    ]);
    const now = BigInt(
      Math.max(Number(block.timestamp), Math.floor(Date.now() / 1000)),
    );
    return {
      revision,
      now,
      rules: rules
        .filter(([rev, rule]) => rev === revision && rule.expiresAt > now)
        .map(([, rule]) => rule),
    };
  }

  private rule(plan: AgentPlan, sourceVault: Address): SourceRule {
    const { request: r } = plan;
    return {
      poolId: this.deployment.pool.poolId,
      sourceChainId: BigInt(plan.sourceChainId),
      sourceVault,
      destinationChainId: BigInt(plan.destinationChainId),
      destinationRecipient: getAddress(r.destinationRecipient ?? r.owner),
      operatorRecipient: this.deployment.operator,
      operatingFloor: BigInt(r.floor),
      accumulationThreshold: BigInt(r.trigger),
      grossLot: BigInt(r.lot),
      maximumFee: BigInt(r.maximumFee),
      minimumNet: BigInt(r.lot) - BigInt(r.maximumFee),
      expiresAt: BigInt(plan.expiresAt),
    };
  }

  private policyData(plan: AgentPlan, rule: SourceRule) {
    return encodeFunctionData({
      abi: M,
      functionName: 'setPolicy',
      args: [plan.merchantId, BigInt(plan.expectedRevision), [rule]],
    });
  }

  async prepare(input: AgentRequest): Promise<AgentPlan> {
    const { deploymentId, coordinator, routes } = this.deployment;
    const request = parseAgentRequest(
      input,
      routes.map((r) => r.chainId),
    );
    const { sourceRoute, destinationRoute } = resolveAgentRequestRoutes(
      this.deployment,
      request,
    );
    const { merchantId } = derivedPooledMerchant(deploymentId, request.owner);
    const coord = this.client(coordinator.chainId);
    const registry = { abi: C, address: coordinator.address };
    const [blocks, sourceVault, state, dep, mandates, operator] =
      await Promise.all([
        Promise.all(
          [coordinator.chainId, ...routes.map((r) => r.chainId)].map(
            async (chainId) => {
              const client = this.client(chainId);
              const [actual, block, code] = await Promise.all([
                client.getChainId(),
                client.getBlock(),
                client.getCode({ address: request.owner }),
              ]);
              if (actual !== chainId) conflict('RPC chain ID mismatch');
              if (code && code !== '0x')
                invalid('Agent setup requires an externally owned account');
              return [chainId, block.number.toString()] as const;
            },
          ),
        ),
        this.canonicalVault(merchantId, request.owner, sourceRoute.chainId),
        this.policy(merchantId),
        coord.readContract({ ...registry, functionName: 'deploymentId' }),
        coord.readContract({ ...registry, functionName: 'mandates' }),
        coord.readContract({ ...registry, functionName: 'operator' }),
        ...routes.map((route) => this.checkRoute(route)),
      ]);
    if (
      dep !== deploymentId ||
      !same(mandates, coordinator.mandates) ||
      !same(operator, this.deployment.operator)
    )
      conflict('Coordinator registry mismatch');
    const plan: AgentPlan = {
      deploymentId,
      merchantId,
      request,
      sourceChainId: sourceRoute.chainId,
      destinationChainId: destinationRoute.chainId,
      expectedRevision: state.revision.toString(),
      expiresAt: (state.now + BigInt(request.validityHours) * 3600n).toString(),
      sourceVault,
      policyRevision: null,
      preferencesPublished: false,
      depositId: null,
      receipts: {},
      previewBlocks: Object.fromEntries(blocks),
    };
    if (state.rules.length) {
      const active = state.rules[0]!;
      if (
        state.rules.length !== 1 ||
        !sourceVault ||
        active.expiresAt > BigInt(plan.expiresAt) ||
        this.policyData(plan, active) !==
          this.policyData(plan, {
            ...this.rule(plan, sourceVault),
            expiresAt: active.expiresAt,
          })
      )
        conflict('An active Sweep policy conflicts with this request');
      plan.expiresAt = active.expiresAt.toString();
      plan.policyRevision = state.revision.toString();
      plan.preferencesPublished = Boolean(
        await this.preferences.read(
          this.deployment,
          derivedPooledMerchant(deploymentId, request.owner),
          state.revision,
          state.now,
        ),
      );
    }
    if (this.endpointStore) {
      const existing = await this.endpointStore.load(merchantId);
      if (
        existing &&
        plan.policyRevision &&
        BigInt(existing.document.expiresAt) > state.now &&
        existing.document.acceptedChainIds.includes(plan.sourceChainId) &&
        existing.document.treasury?.policyRevision === plan.policyRevision
      ) {
        plan.endpointPublished = true;
      } else {
        const wallNow = BigInt(Math.floor(Date.now() / 1000));
        plan.endpointPublished = false;
        plan.endpointRevision = (
          BigInt(existing?.document.revision ?? 0) + 1n
        ).toString();
        plan.endpointIssuedAt = (
          state.now < wallNow ? state.now : wallNow
        ).toString();
        plan.endpointAcceptedChainIds = [
          ...new Set([
            ...(existing?.document.acceptedChainIds ?? []),
            plan.sourceChainId,
          ]),
        ];
      }
    }
    plan.funding = await previewAgentFunding(
      this.deployment,
      this.clients,
      plan,
    );
    return plan;
  }

  private preference(plan: AgentPlan) {
    if (!plan.policyRevision) conflict('Confirm the on-chain mandate first');
    return {
      deploymentId: plan.deploymentId,
      merchantId: plan.merchantId,
      owner: plan.request.owner,
      policyRevision: plan.policyRevision,
      destinationChainId: plan.destinationChainId,
      expiresAt: plan.expiresAt,
    };
  }

  private endpoint(plan: AgentPlan): MerchantEndpoint {
    if (
      !plan.policyRevision ||
      !plan.endpointRevision ||
      !plan.endpointIssuedAt ||
      !plan.endpointAcceptedChainIds
    )
      conflict('Confirm the on-chain mandate and endpoint terms first');
    return {
      deploymentId: plan.deploymentId,
      merchantId: plan.merchantId,
      endpointId: 'report',
      owner: plan.request.owner,
      revision: plan.endpointRevision,
      issuedAt: plan.endpointIssuedAt,
      expiresAt: plan.expiresAt,
      acceptedChainIds: plan.endpointAcceptedChainIds,
      treasury: {
        policyRevision: plan.policyRevision,
        destinationsInPreferenceOrder: [plan.destinationChainId],
        allowRetainLocally: false,
      },
    };
  }

  private async checkState(plan: AgentPlan) {
    const { revision, now, rules } = await this.policy(plan.merchantId);
    if (BigInt(plan.expiresAt) <= now) conflict('Sweep mandate expired');
    if (revision.toString() !== (plan.policyRevision ?? plan.expectedRevision))
      conflict('Sweep policy changed after preview');
    if (
      plan.policyRevision &&
      (!plan.sourceVault ||
        rules.length !== 1 ||
        this.policyData(plan, rules[0]!) !==
          this.policyData(plan, this.rule(plan, plan.sourceVault)))
    )
      conflict('Active mandate differs from the job');
  }

  async next(plan: AgentPlan): Promise<AgentAction> {
    const { deployment: d } = this;
    if (plan.deploymentId !== d.deploymentId) conflict('Deployment changed');
    if (
      !plan.preferencesPublished ||
      (this.endpointStore && !plan.endpointPublished)
    )
      await this.checkState(plan);
    const sourceRoute = d.routes.find((r) => r.chainId === plan.sourceChainId);
    if (!sourceRoute) conflict('Unsupported source chain');
    const sourceVault =
      plan.sourceVault ??
      (await this.canonicalVault(
        plan.merchantId,
        plan.request.owner,
        plan.sourceChainId,
      ));
    if (!sourceVault)
      return transaction(
        'vault',
        plan.sourceChainId,
        sourceRoute.router,
        encodeFunctionData({ abi: R, functionName: 'createMerchantVault' }),
      );
    if (!plan.policyRevision)
      return transaction(
        'policy',
        d.coordinator.chainId,
        d.coordinator.mandates,
        this.policyData(plan, this.rule(plan, sourceVault)),
      );
    if (!plan.preferencesPublished)
      return {
        kind: 'signature',
        step: 'preferences',
        message: agentPreferenceMessage(this.preference(plan)),
      };
    if (this.endpointStore && !plan.endpointPublished)
      return {
        kind: 'signature',
        step: 'endpoint',
        message: merchantEndpointMessage(this.endpoint(plan)),
      };
    const lp = plan.request.deposit;
    if (lp && !plan.depositId) {
      const route = d.routes.find((r) => r.chainId === lp.chainId)!;
      const client = this.client(route.chainId);
      const allowance = await client.readContract({
        abi: erc20Abi,
        address: route.token,
        functionName: 'allowance',
        args: [plan.request.owner, route.poolVault],
      });
      if (allowance < BigInt(lp.amount))
        return transaction(
          'approve',
          route.chainId,
          route.token,
          encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [route.poolVault, BigInt(lp.amount)],
          }),
        );
      return transaction(
        'deposit',
        route.chainId,
        route.poolVault,
        encodeFunctionData({
          abi: V,
          functionName: 'queueDeposit',
          args: [BigInt(lp.amount), BigInt(lp.minimumShares)],
        }),
      );
    }
    return { kind: 'complete' };
  }

  async confirm(
    plan: AgentPlan,
    action: AgentAction,
    proof: { hash?: Hex; signature?: Hex },
  ): Promise<AgentPlan> {
    if (action.kind === 'complete') conflict('Job already complete');
    if (action.kind === 'signature') {
      if (!proof.signature || !/^0x[0-9a-fA-F]{130}$/.test(proof.signature))
        invalid('Expected an EOA message signature');
      await this.checkState(plan);
      if (action.step === 'endpoint') {
        if (!this.endpointStore || !this.acceptance)
          throw new AgentActionError(503, 'Endpoint store unavailable');
        const document = this.endpoint(plan);
        if (merchantEndpointMessage(document) !== action.message)
          conflict('Stale endpoint signature request');
        const record: SignedMerchantEndpoint = {
          document,
          signature: proof.signature,
        };
        try {
          await this.acceptance.configuration(plan.merchantId, record);
        } catch (error) {
          invalid(
            error instanceof Error
              ? error.message
              : 'Endpoint authorization failed',
          );
        }
        const saved = await this.endpointStore.save(plan.merchantId, record);
        if (saved.status === 409) conflict('endpoint_revision_conflict');
        return { ...plan, endpointPublished: true };
      }
      const pref = this.preference(plan);
      if (agentPreferenceMessage(pref) !== action.message)
        conflict('Stale preference signature request');
      try {
        await this.preferences.publish(pref, proof.signature);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Invalid agent preference signature'
        )
          invalid(error.message);
        throw error;
      }
      return { ...plan, preferencesPublished: true };
    }
    if (!proof.hash || !isHash(proof.hash))
      invalid('Expected a transaction hash');
    const { hash } = proof;
    const client = this.client(action.chainId);
    if ((await client.getChainId()) !== action.chainId)
      conflict('RPC chain mismatch');
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => {
      throw new AgentActionError(503, 'Receipt pending or unavailable');
    });
    const [tx, block] = await Promise.all([
      client.getTransaction({ hash }),
      client.getBlock({ blockNumber: receipt.blockNumber }),
    ]);
    if (block.hash !== receipt.blockHash || tx.blockHash !== receipt.blockHash)
      throw new AgentActionError(503, 'Receipt is not canonical');
    if (
      receipt.status !== 'success' ||
      !same(tx.from, plan.request.owner) ||
      !tx.to ||
      !same(tx.to, action.to) ||
      tx.input !== action.data ||
      tx.value !== 0n ||
      receipt.blockNumber <= BigInt(plan.previewBlocks[action.chainId]!)
    )
      invalid('Transaction does not confirm the prepared action');
    const updated = {
      ...plan,
      receipts: { ...plan.receipts, [action.step]: hash },
    };
    const logs = receipt.logs.filter((l) => same(l.address, action.to));
    if (action.step === 'vault') {
      const created = parseEventLogs({
        abi: R,
        eventName: 'MerchantVaultCreated',
        logs,
      }).find(
        (e) =>
          e.args.merchantId === plan.merchantId &&
          same(e.args.owner, plan.request.owner),
      );
      const vault = await this.canonicalVault(
        plan.merchantId,
        plan.request.owner,
        plan.sourceChainId,
      );
      if (!created || !vault || !same(vault, created.args.vault))
        invalid('Canonical vault creation evidence missing');
      updated.sourceVault = vault;
    } else if (action.step === 'policy') {
      const revision = BigInt(plan.expectedRevision) + 1n;
      const event = parseEventLogs({
        abi: M,
        eventName: 'PolicyUpdated',
        logs,
      }).find(
        (e) =>
          e.args.merchantId === plan.merchantId && e.args.revision === revision,
      );
      if (
        !event ||
        event.args.rules.length !== 1 ||
        this.policyData(plan, event.args.rules[0]!) !== action.data
      )
        invalid('Policy update evidence missing');
      updated.policyRevision = revision.toString();
      updated.sourceVault = await this.canonicalVault(
        plan.merchantId,
        plan.request.owner,
        plan.sourceChainId,
      );
      await this.checkState(updated);
    } else if (action.step === 'deposit') {
      const lp = plan.request.deposit!;
      const queued = parseEventLogs({
        abi: V,
        eventName: 'DepositQueued',
        logs,
      }).find(
        (e) =>
          same(e.args.maker, plan.request.owner) &&
          e.args.amount === BigInt(lp.amount) &&
          e.args.minimum === BigInt(lp.minimumShares),
      );
      if (!queued) invalid('Deposit queue evidence missing');
      updated.depositId = queued.args.id;
    } else {
      const lp = plan.request.deposit!;
      const route = this.deployment.routes.find(
        (r) => r.chainId === lp.chainId,
      )!;
      const granted = parseEventLogs({
        abi: erc20Abi,
        eventName: 'Approval',
        logs,
      }).some(
        (e) =>
          same(e.args.owner, plan.request.owner) &&
          same(e.args.spender, route.poolVault) &&
          e.args.value === BigInt(lp.amount),
      );
      if (!granted) invalid('Exact approval evidence missing');
    }
    return updated;
  }
}
