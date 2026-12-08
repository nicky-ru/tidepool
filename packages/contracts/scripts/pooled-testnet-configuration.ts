import assert from 'node:assert/strict';
import { pooledAbis } from '@reactive402/shared/pooled';
import {
  decodeAbiParameters,
  getAbiItem,
  getContract,
  isAddressEqual,
  keccak256,
  maxUint256,
  parseAbiParameters,
  stringToHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import type {
  CreationStep,
  PaymentChain as PaymentNetwork,
  PooledClient,
  PooledNetwork,
} from './pooled-testnet-creation.js';
import type { PooledArgs } from '../ignition/modules/PooledOperator.js';

const paymentNetworks = {
  base: 'baseSepolia',
  unichain: 'unichainSepolia',
} as const;
type PaymentChain = keyof typeof paymentNetworks;

export const reserveVariables = {
  lasna: 'LASNA_RESERVE_WEI',
  baseSepolia: 'BASE_RESERVE_WEI',
  unichainSepolia: 'UNICHAIN_RESERVE_WEI',
} as const;

const inventoryFloor = 1_000_000n;
const correctiveTarget = 100_000_000n;
const chainCaps = [1_000_000_000n, 1_000_000_000n] as const;
const shareTargets = [correctiveTarget, correctiveTarget] as const;
const makerCap = 1_000_000_000n;

export const configurationSteps = {
  'register-pool': 'lasna',
  'register-base-route': 'lasna',
  'register-unichain-route': 'lasna',
  'configure-share-limits': 'lasna',
  'base-admit-pool': 'baseSepolia',
  'unichain-admit-pool': 'unichainSepolia',
  'base-admit-corrective': 'baseSepolia',
  'unichain-admit-corrective': 'unichainSepolia',
  'base-set-corrective-target': 'baseSepolia',
  'unichain-set-corrective-target': 'unichainSepolia',
  'fund-coordinator-reserve': 'lasna',
  'base-fund-router-reserve': 'baseSepolia',
  'unichain-fund-router-reserve': 'unichainSepolia',
  'bind-base-pool-vault': 'lasna',
  'bind-unichain-pool-vault': 'lasna',
  'bind-base-corrective-vault': 'lasna',
  'bind-unichain-corrective-vault': 'lasna',
  'set-automator': 'lasna',
  'fund-automator-reserve': 'lasna',
  'automator-subscribe-base': 'lasna',
  'automator-subscribe-unichain': 'lasna',
  'automator-floor-base': 'lasna',
  'automator-floor-unichain': 'lasna',
  'verify-pool': 'lasna',
} as const satisfies Record<string, PooledNetwork>;

type ConfigurationStep = keyof typeof configurationSteps;

export interface ConfigurationContext {
  poolId: Hex;
  deploymentId: Hex;
  operator: Address;
  hasAutomator: boolean;
  reserveAmount?: string | undefined;
  correctiveOwner(): Address;
  chainId(network: PooledNetwork): number;
  client(network: PooledNetwork): Promise<PooledClient>;
  confirmed(step: CreationStep): Promise<Address>;
  route(network: PaymentNetwork): { token: Address; callbackProxy: Address };
  requireStep(
    step: string,
  ): Promise<{ blockNumber: bigint; transactionHash: Hex }>;
}

interface ConfigurationTransaction {
  contract: string;
  target: Address;
  method: string;
  args: PooledArgs;
  effect: string;
  value?: bigint;
  check?: () => Promise<void>;
}

export function correctiveIdentity(context: ConfigurationContext) {
  const owner = context.correctiveOwner();
  return {
    owner,
    participantId: keccak256(
      stringToHex(`${context.deploymentId}/participant/${owner}`),
    ),
  };
}

async function coordinatorContract(context: ConfigurationContext) {
  return getContract({
    client: await context.client('lasna'),
    address: await context.confirmed('coordinator'),
    abi: pooledAbis.PooledCoordinator,
  });
}

async function shareRegister(context: ConfigurationContext) {
  return getContract({
    client: await context.client('lasna'),
    address: await context.confirmed('share-register'),
    abi: pooledAbis.PoolShareRegister,
  });
}

async function automatorContract(context: ConfigurationContext) {
  return getContract({
    client: await context.client('lasna'),
    address: await context.confirmed('automator'),
    abi: pooledAbis.SweepAutomator,
  });
}

async function paymentRoute(
  context: ConfigurationContext,
  label: PaymentChain,
) {
  const network = paymentNetworks[label];
  const client = await context.client(network);
  const chainId = BigInt(context.chainId(network));
  const { token } = context.route(network);
  const router = getContract({
    client,
    address: await context.confirmed(`${label}-router`),
    abi: pooledAbis.PooledRouter,
  });
  const poolVault = async () =>
    getContract({
      client,
      address: await context.confirmed(`${label}-pool-vault`),
      abi: pooledAbis.PoolVault,
    });
  const correctiveVault = () => context.confirmed(`${label}-corrective-vault`);
  return {
    label,
    network,
    client,
    chainId,
    token,
    router,
    poolVault,
    correctiveVault,
  };
}

type Route = Awaited<ReturnType<typeof paymentRoute>>;
type Coordinator = Awaited<ReturnType<typeof coordinatorContract>>;
type Automator = Awaited<ReturnType<typeof automatorContract>>;
type Payer = Coordinator | Automator | Route['router'];

function assertAddress(actual: Address, expected: Address, label: string) {
  assert(
    isAddressEqual(actual, expected),
    `${label}: expected ${expected}, got ${actual}`,
  );
}

async function assertRoute(coordinator: Coordinator, route: Route) {
  const [router, token] = await coordinator.read.routes([route.chainId]);
  assertAddress(
    router,
    route.router.address,
    `${route.label} Lasna route router`,
  );
  assertAddress(token, route.token, `${route.label} Lasna route token`);
}

async function assertPoolAdmission(
  context: ConfigurationContext,
  route: Route,
) {
  const vault = await route.poolVault();
  const [registered, floor, admitted] = await Promise.all([
    route.router.read.poolVault([context.poolId]),
    route.router.read.inventoryFloor([context.poolId]),
    route.router.read.admittedVault([vault.address]),
  ]);
  assertAddress(
    registered,
    vault.address,
    `${route.label} admitted pool vault`,
  );
  assert.equal(floor, inventoryFloor, `${route.label} inventory floor`);
  assert(admitted, `${route.label} pool vault is not admitted`);
}

async function assertCorrectiveAdmission(
  context: ConfigurationContext,
  route: Route,
) {
  const { participantId } = correctiveIdentity(context);
  const vault = await route.correctiveVault();
  const [registered, target, admitted, participant] = await Promise.all([
    route.router.read.correctiveVault([participantId]),
    route.router.read.correctiveTarget([context.poolId]),
    route.router.read.admittedVault([vault]),
    route.router.read.vaultParticipant([vault]),
  ]);
  assertAddress(registered, vault, `${route.label} admitted corrective vault`);
  assert.equal(target, correctiveTarget, `${route.label} corrective target`);
  assert(
    admitted && participant === participantId,
    `${route.label} corrective vault is not admitted for its owner`,
  );
}

function fundReserve(
  network: PooledNetwork,
  contract: 'PooledCoordinator' | 'PooledRouter' | 'SweepAutomator',
  payer: Payer,
  recordedOrReviewedAmount?: string,
): ConfigurationTransaction {
  const variable = reserveVariables[network];
  const input = process.env[variable] ?? recordedOrReviewedAmount;
  assert(
    input && /^[1-9][0-9]{0,77}$/.test(input),
    `Export ${variable} as a positive integer in wei`,
  );
  const value = BigInt(input);
  assert(value <= maxUint256, `${variable} exceeds uint256`);
  return {
    contract,
    target: payer.address,
    method: 'fundReserve',
    args: [],
    value,
    effect: `Deposit ${value} wei into the Omni reserve of ${payer.address}`,
    check: async () => {
      const [, reserve, debt] = await payer.read.fundingStatus();
      console.log(
        `Existing Omni reserve ${reserve} wei, outstanding debt ${debt} wei`,
      );
      assert(
        value > debt,
        `${variable} must cover ${debt} wei of debt and leave a positive reserve`,
      );
    },
  };
}

async function assertFunded(payer: Payer, label: string) {
  const [, reserve, debt] = await payer.read.fundingStatus();
  assert(
    reserve > 0n && debt === 0n,
    `${label} needs a positive Omni reserve with no debt. Reserve ${reserve} wei, debt ${debt} wei.`,
  );
  console.log(`${label} Omni reserve ${reserve} wei, debt ${debt} wei`);
}

async function checkBinding(
  context: ConfigurationContext,
  coordinator: Coordinator,
  route: Route,
  kind: 'pool' | 'corrective',
) {
  await Promise.all([
    context.requireStep('fund-coordinator-reserve'),
    context.requireStep('base-fund-router-reserve'),
    context.requireStep('unichain-fund-router-reserve'),
  ]);
  const peer = await paymentRoute(
    context,
    route.label === 'base' ? 'unichain' : 'base',
  );
  await Promise.all([
    assertRoute(coordinator, route),
    assertFunded(coordinator, 'Lasna coordinator'),
    assertFunded(route.router, `${route.label} router`),
    assertFunded(peer.router, `${peer.label} router`),
    kind === 'pool'
      ? assertPoolAdmission(context, route)
      : assertCorrectiveAdmission(context, route),
  ]);
}

async function checkAutomatorRoute(
  context: ConfigurationContext,
  automator: Automator,
  route: Route,
) {
  await context.requireStep('fund-automator-reserve');
  const coordinator = await coordinatorContract(context);
  await Promise.all([
    assertRoute(coordinator, route),
    assertFunded(automator, 'SweepAutomator'),
  ]);
}

const snapshotEvent = getAbiItem({
  abi: pooledAbis.PooledCoordinator,
  name: 'VaultSnapshot',
});
const routeSubscribedEvent = getAbiItem({
  abi: pooledAbis.SweepAutomator,
  name: 'RouteSubscribed',
});
const evidenceEvent = getAbiItem({
  abi: pooledAbis.PooledRouter,
  name: 'Evidence',
});
const snapshotParameters = parseAbiParameters(
  'uint256 generation, uint256 cash, uint256 free',
);

export class PendingPoolSnapshotError extends Error {}

async function verifySnapshot(
  context: ConfigurationContext,
  route: Route,
  coordinator: Coordinator,
  vault: Address,
  kind: 'pool' | 'corrective',
) {
  const { blockNumber: bindBlock } = await context.requireStep(
    `bind-${route.label}-${kind}-vault`,
  );
  const lasna = await context.client('lasna');
  const lastBlock = await lasna.getBlockNumber();
  const [ready, , , generation] = await coordinator.read.observation(
    [route.chainId, vault],
    { blockNumber: lastBlock },
  );
  if (!ready || generation === 0n)
    throw new PendingPoolSnapshotError(
      `Pending authenticated ${route.label} ${kind} snapshot for ${vault}`,
    );

  // Query backwards in bounded ranges. A current generation can supersede the first
  // snapshot after an operator requests reconciliation.
  const range = 2_000n;
  for (let toBlock = lastBlock; toBlock >= bindBlock;) {
    const fromBlock =
      toBlock - bindBlock < range ? bindBlock : toBlock - range + 1n;
    const logs = await lasna.getLogs({
      address: coordinator.address,
      event: snapshotEvent,
      args: { chainId: route.chainId, vault },
      fromBlock,
      toBlock,
      strict: true,
    });
    const observed = logs
      .reverse()
      .find((log) => log.args.generation === generation);
    if (observed) {
      const { blockNumber, logIndex, cash, free } = observed.args;
      const evidence = (
        await route.client.getLogs({
          address: route.router.address,
          event: evidenceEvent,
          fromBlock: blockNumber,
          toBlock: blockNumber,
          strict: true,
        })
      ).find((log) => BigInt(log.logIndex) === logIndex);
      assert(
        evidence,
        `Canonical ${route.label} router evidence missing at block ${blockNumber}, log ${logIndex}`,
      );
      const args = evidence.args;
      assert(
        args.deploymentId === context.deploymentId &&
          isAddressEqual(args.vault, vault) &&
          isAddressEqual(args.token, route.token) &&
          args.kind === 0 &&
          args.subject === zeroHash,
        `Unexpected ${route.label} router snapshot identity`,
      );
      assert.deepEqual(
        decodeAbiParameters(snapshotParameters, args.data),
        [generation, cash, free],
        `Snapshot value mismatch for ${route.label} ${vault}`,
      );
      console.log(
        `${route.label} ${kind} vault ${vault}, generation ${generation}, snapshot cash ${cash} and free balance ${free} atomic USDC`,
      );
      console.log(
        `  Origin ${evidence.transactionHash}, Lasna ${observed.transactionHash}`,
      );
      return;
    }
    toBlock = fromBlock - 1n;
  }
  throw new Error(
    `Lasna authentication event missing for ${route.label} ${kind} snapshot generation ${generation}`,
  );
}

async function verifyPool(context: ConfigurationContext) {
  const [coordinator, register] = await Promise.all([
    coordinatorContract(context),
    shareRegister(context),
  ]);
  const { poolId } = context;
  const { owner, participantId } = correctiveIdentity(context);
  const [registered, correctiveOwner, cap] = await Promise.all([
    coordinator.read.registers([poolId]),
    coordinator.read.correctiveOwner([participantId]),
    register.read.maxMakerShares(),
  ]);
  assertAddress(registered, register.address, 'Lasna pool share register');
  assertAddress(correctiveOwner, owner, 'Lasna corrective vault owner');
  assert.equal(cap, makerCap, 'LP share cap');
  await assertFunded(coordinator, 'Lasna coordinator');
  const automator = context.hasAutomator
    ? await automatorContract(context)
    : undefined;
  if (automator) {
    assertAddress(
      await coordinator.read.automator(),
      automator.address,
      'Lasna coordinator automator',
    );
    await assertFunded(automator, 'SweepAutomator');
  }
  const lasna = automator ? await context.client('lasna') : undefined;
  for (const [index, label] of (['base', 'unichain'] as const).entries()) {
    const route = await paymentRoute(context, label);
    const vault = await route.poolVault();
    const corrective = await route.correctiveVault();
    const [chain, cap, target, poolBinding, correctiveBinding] =
      await Promise.all([
        register.read.chainIds([BigInt(index)]),
        register.read.caps([BigInt(index)]),
        register.read.targets([BigInt(index)]),
        coordinator.read.poolVaults([poolId, route.chainId]),
        coordinator.read.correctiveVaults([participantId, route.chainId]),
      ]);
    assert.equal(chain, route.chainId, `${label} register chain`);
    assert.equal(cap, chainCaps[index], `${label} share cap`);
    assert.equal(target, shareTargets[index], `${label} share target`);
    assertAddress(poolBinding, vault.address, `${label} Lasna pool binding`);
    assertAddress(
      correctiveBinding,
      corrective,
      `${label} Lasna corrective binding`,
    );
    await Promise.all([
      assertRoute(coordinator, route),
      assertPoolAdmission(context, route),
      assertCorrectiveAdmission(context, route),
      assertFunded(route.router, `${label} router`),
    ]);
    if (automator && lasna) {
      const [floor, subscribedStep] = await Promise.all([
        automator.read.destinationFloors([route.chainId]),
        context.requireStep(`automator-subscribe-${label}`),
      ]);
      assert.equal(
        floor,
        inventoryFloor,
        `${label} automator destination floor`,
      );
      const subscribedLogs = await lasna.getLogs({
        address: automator.address,
        event: routeSubscribedEvent,
        args: { chainId: route.chainId },
        fromBlock: subscribedStep.blockNumber,
        toBlock: subscribedStep.blockNumber,
        strict: true,
      });
      assert(
        subscribedLogs.some(
          (log) =>
            log.transactionHash === subscribedStep.transactionHash &&
            isAddressEqual(log.args.router, route.router.address),
        ),
        `${label} automator RouteSubscribed event missing in ${subscribedStep.transactionHash}`,
      );
    }
    await verifySnapshot(context, route, coordinator, vault.address, 'pool');
    await verifySnapshot(context, route, coordinator, corrective, 'corrective');
  }
  console.log(
    `Verified pool ${poolId} and its four authenticated vault snapshots`,
  );
}

export async function planConfiguration(
  step: ConfigurationStep,
  context: ConfigurationContext,
): Promise<ConfigurationTransaction | undefined> {
  if (step === 'verify-pool') {
    await verifyPool(context);
    return undefined;
  }

  const { poolId } = context;
  if (step === 'configure-share-limits') {
    const register = await shareRegister(context);
    return {
      contract: 'PoolShareRegister',
      target: register.address,
      method: 'configureLimits',
      args: [chainCaps, shareTargets, makerCap],
      effect:
        'Set 1,000 USDC chain caps, 100 USDC chain targets, and a 1,000-share cap per liquidity provider',
      check: async () => {
        assert.equal(
          await register.read.maxMakerShares(),
          0n,
          'Share limits already configured. Reconcile the setup receipt before changing them.',
        );
      },
    };
  }

  if (step === 'register-pool') {
    const [coordinator, register] = await Promise.all([
      coordinatorContract(context),
      shareRegister(context),
    ]);
    return {
      contract: 'PooledCoordinator',
      target: coordinator.address,
      method: 'registerPool',
      args: [poolId, register.address],
      effect: `Register pool ${poolId} with share register ${register.address}`,
    };
  }
  if (step === 'fund-coordinator-reserve') {
    const coordinator = await coordinatorContract(context);
    return fundReserve(
      'lasna',
      'PooledCoordinator',
      coordinator,
      context.reserveAmount,
    );
  }
  if (step === 'set-automator') {
    const [coordinator, automator] = await Promise.all([
      coordinatorContract(context),
      automatorContract(context),
    ]);
    return {
      contract: 'PooledCoordinator',
      target: coordinator.address,
      method: 'setAutomator',
      args: [automator.address],
      effect: `Set SweepAutomator ${automator.address} on PooledCoordinator`,
      check: async () => {
        assert.equal(
          await coordinator.read.automator(),
          zeroAddress,
          'SweepAutomator already set on PooledCoordinator. Reconcile the setup receipt before changing it.',
        );
      },
    };
  }
  if (step === 'fund-automator-reserve') {
    const automator = await automatorContract(context);
    return fundReserve(
      'lasna',
      'SweepAutomator',
      automator,
      context.reserveAmount,
    );
  }

  const label = step.split('-').includes('base') ? 'base' : 'unichain';
  const route = await paymentRoute(context, label);
  const { network, chainId, router, token } = route;

  switch (step) {
    case 'register-base-route':
    case 'register-unichain-route': {
      const coordinator = await coordinatorContract(context);
      return {
        contract: 'PooledCoordinator',
        target: coordinator.address,
        method: 'registerRoute',
        args: [chainId, router.address, token],
        effect: `Register ${label} router ${router.address} and canonical USDC ${token} on Lasna`,
      };
    }
    case 'base-admit-pool':
    case 'unichain-admit-pool': {
      const vault = await route.poolVault();
      return {
        contract: 'PooledRouter',
        target: router.address,
        method: 'admitPool',
        args: [poolId, vault.address, inventoryFloor],
        effect: `Admit pool vault ${vault.address} on ${label} with a 1 USDC inventory floor`,
      };
    }
    case 'base-admit-corrective':
    case 'unichain-admit-corrective': {
      const vault = await route.correctiveVault();
      const { owner, participantId } = correctiveIdentity(context);
      return {
        contract: 'PooledRouter',
        target: router.address,
        method: 'admitCorrective',
        args: [participantId, vault],
        effect: `Admit corrective vault ${vault} for owner ${owner}`,
      };
    }
    case 'base-set-corrective-target':
    case 'unichain-set-corrective-target':
      return {
        contract: 'PooledRouter',
        target: router.address,
        method: 'setCorrectiveTarget',
        args: [poolId, correctiveTarget],
        effect: `Set the ${label} corrective target to 100 USDC`,
        check: async () => {
          assert.equal(
            await router.read.correctiveTarget([poolId]),
            0n,
            'Corrective target already configured. Reconcile the setup receipt before changing it.',
          );
        },
      };
    case 'base-fund-router-reserve':
    case 'unichain-fund-router-reserve':
      return fundReserve(
        network,
        'PooledRouter',
        router,
        context.reserveAmount,
      );
    case 'bind-base-pool-vault':
    case 'bind-unichain-pool-vault': {
      const coordinator = await coordinatorContract(context);
      const vault = await route.poolVault();
      return {
        contract: 'PooledCoordinator',
        target: coordinator.address,
        method: 'bindPoolVault',
        args: [poolId, chainId, vault.address],
        effect: `Bind ${label} pool vault ${vault.address} on Lasna and request its first snapshot`,
        check: () => checkBinding(context, coordinator, route, 'pool'),
      };
    }
    case 'automator-subscribe-base':
    case 'automator-subscribe-unichain': {
      const automator = await automatorContract(context);
      return {
        contract: 'SweepAutomator',
        target: automator.address,
        method: 'registerRouteSubscription',
        args: [chainId],
        effect: `Subscribe SweepAutomator to MerchantVaultCreated on ${label} (${chainId})`,
        check: () => checkAutomatorRoute(context, automator, route),
      };
    }
    case 'automator-floor-base':
    case 'automator-floor-unichain': {
      const automator = await automatorContract(context);
      return {
        contract: 'SweepAutomator',
        target: automator.address,
        method: 'setDestinationFloor',
        args: [chainId, inventoryFloor],
        effect: `Set SweepAutomator destination floor on ${label} (${chainId}) to 1 USDC`,
        check: () => checkAutomatorRoute(context, automator, route),
      };
    }
    case 'bind-base-corrective-vault':
    case 'bind-unichain-corrective-vault': {
      const coordinator = await coordinatorContract(context);
      const vault = await route.correctiveVault();
      const { owner, participantId } = correctiveIdentity(context);
      return {
        contract: 'PooledCoordinator',
        target: coordinator.address,
        method: 'bindCorrective',
        args: [participantId, owner, chainId, vault],
        effect: `Bind ${label} corrective vault ${vault} for owner ${owner} on Lasna and request its first snapshot`,
        check: () => checkBinding(context, coordinator, route, 'corrective'),
      };
    }
  }
}
