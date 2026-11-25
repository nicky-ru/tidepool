import {
  authorizeMerchantEndpoint,
  merchantEndpointMessage,
  pooledMerchantVault,
  type MerchantEndpoint,
  type PooledAcceptanceOption,
  type PooledDeployment,
  type PooledMerchant,
  type PooledTreasuryView,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import { parseUsdc } from '@reactive402/shared';
import { isAddressEqual, parseAbi, type Address } from 'viem';
import {
  chainName,
  get,
  isNotFound,
  M,
  requireRegistry,
  requireRoute,
  usd,
  type LocalWallet,
} from './local.js';

export type AcceptanceView = {
  deploymentId: string;
  merchantId: string;
  revision: string;
  expiresAt: string;
  readiness: {
    chainId: number;
    observation: { blockNumber: string; timestamp: string } | null;
    accepted: boolean;
  }[];
  accepts: PooledAcceptanceOption[];
};

export async function endpoint(merchant: PooledMerchant) {
  return get<SignedMerchantEndpoint>(
    `/merchants/${merchant.merchantId}/endpoint`,
  ).catch((error: unknown) => {
    if (isNotFound(error)) return null;
    throw error;
  });
}
export const mandates = (d: PooledDeployment) =>
  ({ abi: M, address: d.coordinator.mandates }) as const;

export async function requireMerchant(
  d: PooledDeployment,
  merchant: PooledMerchant,
  account: Address,
) {
  const { coord, registry } = await requireRegistry(d);
  const [binding, mandate] = await Promise.all([
    coord.readContract({
      ...registry,
      functionName: 'merchants',
      args: [merchant.merchantId],
    }),
    coord.readContract({ ...registry, functionName: 'mandates' }),
  ]);
  if (
    binding[0] !== merchant.participantId ||
    !isAddressEqual(binding[1], account) ||
    !isAddressEqual(merchant.owner, account) ||
    !isAddressEqual(mandate, d.coordinator.mandates)
  )
    throw new Error(
      'The active wallet is outside this merchant’s live registry binding.',
    );
  return { coord, registry };
}

const vaultAbi = parseAbi([
  'function owner() view returns (address)',
  'function token() view returns (address)',
  'function router() view returns (address)',
  'function freeBalance() view returns (uint256)',
  'function withdraw(address recipient, uint256 amount)',
]);

export async function requireMerchantVault(
  d: PooledDeployment,
  merchant: PooledMerchant,
  account: Address,
  chainId: number,
) {
  const [{ coord, registry }, { rpc, route, router }] = await Promise.all([
    requireMerchant(d, merchant, account),
    requireRoute(d, chainId),
  ]);
  const vault = {
    abi: vaultAbi,
    address: pooledMerchantVault(route, merchant.merchantId),
  } as const;
  const [owner, token, boundRouter, coordVault, routerVault] =
    await Promise.all([
      rpc.readContract({ ...vault, functionName: 'owner' }),
      rpc.readContract({ ...vault, functionName: 'token' }),
      rpc.readContract({ ...vault, functionName: 'router' }),
      coord.readContract({
        ...registry,
        functionName: 'merchantVaults',
        args: [merchant.merchantId, BigInt(chainId)],
      }),
      rpc.readContract({
        ...router,
        functionName: 'merchantVault',
        args: [merchant.merchantId],
      }),
    ]);
  if (
    !isAddressEqual(owner, account) ||
    !isAddressEqual(token, route.token) ||
    !isAddressEqual(boundRouter, route.router) ||
    !isAddressEqual(coordVault, vault.address) ||
    !isAddressEqual(routerVault, vault.address)
  )
    throw new Error(
      'The merchant’s vault binding changed. Reload this deployment.',
    );
  return { rpc, vault };
}

export async function publishEndpoint(
  d: PooledDeployment,
  merchant: PooledMerchant,
  wallet: LocalWallet,
  account: Address,
  expected: string,
  update: Pick<MerchantEndpoint, 'acceptedChainIds'> &
    Partial<Pick<MerchantEndpoint, 'treasury'>>,
  requireCurrentPolicy: boolean,
) {
  const { coord } = await requireMerchant(d, merchant, account);
  const [current, block, activePolicy] = await Promise.all([
    endpoint(merchant),
    coord.getBlock(),
    coord.readContract({
      ...mandates(d),
      functionName: 'revision',
      args: [merchant.merchantId],
    }),
    ...update.acceptedChainIds.map((chainId) =>
      requireMerchantVault(d, merchant, account, chainId),
    ),
  ]);
  if ((current?.document.revision ?? '0') !== expected)
    throw new Error(
      'Acceptance changed since review. Review the latest payment chains.',
    );
  if (
    requireCurrentPolicy &&
    update.treasury &&
    update.treasury.policyRevision !== activePolicy.toString()
  )
    throw new Error(
      'The live treasury policy changed. Review its latest revision before signing.',
    );
  const wall = BigInt(Math.floor(Date.now() / 1000));
  const now = block.timestamp > wall ? block.timestamp : wall;
  const document: MerchantEndpoint = {
    deploymentId: d.deploymentId,
    merchantId: merchant.merchantId,
    endpointId: 'report',
    revision: (BigInt(expected) + 1n).toString(),
    issuedAt: now.toString(),
    expiresAt: (now + 86_400n).toString(),
    ...update,
  };
  const signer = await wallet.signer(d.coordinator.chainId, account);
  const signature = await signer.signMessage({
    message: merchantEndpointMessage(document),
  });
  await wallet.signer(d.coordinator.chainId, account);
  await authorizeMerchantEndpoint(d, merchant, { document, signature }, now);
  await get<SignedMerchantEndpoint>(
    `/merchants/${merchant.merchantId}/endpoint`,
    'PUT',
    { document, signature },
  );
}

export type PolicyRouteDraft = {
  floor: string;
  threshold: string;
  lot: string;
  fee: string;
  hours: string;
};
export type PolicyDraft = PolicyRouteDraft & {
  mode: 'strict' | 'flexible' | 'paused';
  source: number;
  destination: number;
  retain: boolean;
};
export function mandateRule(
  d: PooledDeployment,
  merchant: PooledMerchant,
  draft: PolicyRouteDraft & Pick<PolicyDraft, 'source' | 'destination'>,
  timestamp: bigint,
) {
  const source = d.routes.find((route) => route.chainId === draft.source);
  const dest = d.routes.find((route) => route.chainId === draft.destination);
  if (!source || !dest || source.chainId === dest.chainId)
    throw new Error('Choose two different pool chains.');
  const grossLot = parseUsdc(draft.lot);
  const accumulationThreshold = parseUsdc(draft.threshold);
  const maximumFee = parseUsdc(draft.fee);
  if (
    grossLot === 0n ||
    accumulationThreshold < grossLot ||
    maximumFee >= grossLot
  )
    throw new Error(
      'Use a positive lot, a trigger at least as large as the lot, and a fee limit below the lot.',
    );
  if (!/^([1-9]|[1-6][0-9]|7[0-2])$/.test(draft.hours))
    throw new Error('Enter a validity between 1 and 72 hours.');
  return {
    poolId: d.pool.poolId,
    sourceChainId: BigInt(source.chainId),
    sourceVault: pooledMerchantVault(source, merchant.merchantId),
    destinationChainId: BigInt(dest.chainId),
    destinationRecipient: pooledMerchantVault(dest, merchant.merchantId),
    operatorRecipient: d.operator,
    accumulationThreshold,
    operatingFloor: parseUsdc(draft.floor),
    grossLot,
    minimumNet: grossLot - maximumFee,
    maximumFee,
    expiresAt: timestamp + BigInt(draft.hours) * 3600n,
  };
}
export type MandateRule = ReturnType<typeof mandateRule>;
export type PolicyTerms = {
  explanation: string;
  net?: bigint;
  fee?: bigint;
  eligible: boolean;
};

export async function previewPolicy(
  d: PooledDeployment,
  view: PooledTreasuryView,
  merchant: PooledMerchant,
  rule: MandateRule,
  retain: boolean,
): Promise<PolicyTerms> {
  const source = Number(rule.sourceChainId);
  const destination = Number(rule.destinationChainId);
  const from = view.merchantBalances.find(
    (b) => b.merchantId === merchant.merchantId && b.chainId === source,
  );
  const to = view.inventory.find((b) => b.chainId === destination);
  if (!from || from.state !== 'ready')
    return {
      explanation: `Waiting for current authenticated ${chainName(source)} observations.`,
      eligible: false,
    };
  if (BigInt(from.free) < rule.accumulationThreshold)
    return {
      explanation: `${usd(rule.accumulationThreshold - BigInt(from.free))} more needed on ${chainName(source)}.`,
      eligible: false,
    };
  if (BigInt(from.free) < rule.grossLot + rule.operatingFloor)
    return {
      explanation: `Your ${chainName(source)} floor would be breached.`,
      eligible: false,
    };
  if (retain)
    return {
      explanation: `Keep ${usd(rule.grossLot)} in your ${chainName(source)} vault at zero settlement fee.`,
      net: rule.grossLot,
      fee: 0n,
      eligible: true,
    };
  if (view.availability)
    return { explanation: blockedReason(view.availability), eligible: false };
  const sourceSignal = view.signals.find((item) => item.chainId === source);
  const destSignal = view.signals.find((item) => item.chainId === destination);
  if (
    !to ||
    to.state !== 'ready' ||
    sourceSignal?.state !== 'ready' ||
    destSignal?.state !== 'ready'
  )
    return {
      explanation:
        'Waiting for authenticated pool observations on both chains.',
      eligible: false,
    };
  const { rpc, router } = await requireRoute(d, destination);
  const floor = await rpc.readContract({
    ...router,
    functionName: 'inventoryFloor',
    args: [d.pool.poolId],
  });
  const p = view.quoteInputs;
  const pressure = (direction: string | null) =>
    direction === 'scarce' ? 1n : direction === 'excess' ? -1n : 0n;
  const raw =
    BigInt(p.automationBps) +
    BigInt(p.basePoolBps) +
    (pressure(destSignal.direction) - pressure(sourceSignal.direction)) *
      BigInt(p.scarcityBps);
  const lower = BigInt(p.minimumTotalBps),
    upper = BigInt(p.maximumTotalBps);
  const bps = raw < lower ? lower : raw > upper ? upper : raw;
  const fee = (rule.grossLot * bps + 9999n) / 10_000n;
  const net = rule.grossLot - fee;
  if (
    fee > rule.maximumFee ||
    fee * 10_000n > rule.grossLot * upper ||
    net <= 0n
  )
    return {
      explanation:
        'Current pricing exceeds the reviewed fee limit after rounding.',
      eligible: false,
    };
  if (BigInt(to.free) < net + floor)
    return {
      explanation: `${chainName(destination)} needs ${usd(net + floor - BigInt(to.free))} more pool inventory to honor the payout and floor.`,
      eligible: false,
    };
  return {
    explanation: `A ${usd(rule.grossLot)} lot is eligible on ${chainName(source)}.`,
    net,
    fee,
    eligible: true,
  };
}

export function blockedReason(reason: string) {
  const messages: Record<string, string> = {
    source_below_threshold_or_floor:
      'Receipt balance is below the trigger or would breach the source floor.',
    source_observation_unavailable:
      'Waiting for a fresh merchant vault observation.',
    merchant_preferences_unavailable:
      'Publish payment and treasury preferences for the current policy revision.',
    destination_not_authorized:
      'The destination is outside this revision’s authorized routes.',
    pool_observation_unavailable: 'Waiting for fresh pool observations.',
    destination_inventory:
      'Available destination inventory is below the payout plus its retained floor.',
    retained_locally:
      'Authorized local retention avoids a cross-chain settlement fee.',
    fee_limit_after_rounding: 'The rounded fee exceeds your authorized limit.',
    treasury_paused:
      'New pool Sweeps are paused. x402 acceptance is independent.',
    pool_busy: 'Wait for the current settlement to finish.',
    epoch_gated: 'New Sweeps wait until the share epoch opens.',
    native_funding: 'A coordinator or callback reserve needs native funding.',
    pool_deficit: 'A pool vault has a deficit. Review the operator incidents.',
    stale_inventory: 'Wait for fresh authenticated inventory on both chains.',
    quote_expired: 'This quote expired. Review a fresh quote before signing.',
    quote_unknown: 'The quote is unavailable. Review a fresh quote.',
    outside_corrective_targets:
      'Reduce the transfer amount to stay within both chain targets.',
    direction_does_not_improve_inventory:
      'This route does not currently improve both chain inventories.',
    corrective_vault_insufficient:
      'Your corrective vault has insufficient USDC for this amount.',
    reconciliation_in_progress:
      'The worker is reconciling chain data. Retry the quote shortly.',
    policy_expired: 'This source authorization has expired.',
    reconciliation_unavailable:
      'The treasury service is reconciling chain data. Retry shortly.',
  };
  return messages[reason] ?? reason.replaceAll('_', ' ');
}
