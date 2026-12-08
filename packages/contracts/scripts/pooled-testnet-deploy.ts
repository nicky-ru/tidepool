import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pooledAbis, type PooledDeployment } from '@reactive402/shared/pooled';
import {
  errorDeploymentResultToExceptionMessage,
  HardhatArtifactResolver,
} from '@nomicfoundation/hardhat-ignition/helpers';
import { MultiProcessMutex } from '@nomicfoundation/hardhat-utils/synchronization';
import {
  deploy,
  DeploymentResultType,
  listTransactions,
  type EIP1193Provider,
  type IgnitionModule,
  type IgnitionModuleResult,
} from '@nomicfoundation/ignition-core';
import type { HardhatRuntimeEnvironment } from 'hardhat/types/hre';
import type { NetworkConnection } from 'hardhat/types/network';
import {
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  http,
  isHash,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { baseSepolia, unichainSepolia } from 'viem/chains';
import { estimateL1Fee } from 'viem/op-stack';
import legacyEvidence from '../../../docs/evidence/pooled-testnet-001-creations.json' with { type: 'json' };
import reference from '../../../docs/network-reference.json' with { type: 'json' };
import {
  pooledAttachment,
  pooledConfiguration,
  pooledCreation,
} from '../ignition/modules/PooledOperator.js';
import {
  configurationSteps,
  correctiveIdentity,
  planConfiguration,
  reserveVariables,
} from './pooled-testnet-configuration.js';
import {
  adoptedSteps,
  creationSteps,
  planCreation,
  pooledAddress,
  verifyCreationIdentity,
  type CreationStep,
  type PaymentChain,
  type PooledClient,
  type PooledNetwork,
} from './pooled-testnet-creation.js';
import { readOptional, writeAtomic } from './testnet-files.js';
import { testnetNetworks, testnetRpc } from './testnet-networks.js';

const system = '0x8888888888888888888888888888888888888888';
const rollups = { baseSepolia, unichainSepolia };
const adoptedRelease = 'pooled-testnet-001';
const permissionlessReleases = [
  'pooled-testnet-002',
  'pooled-testnet-003',
  'pooled-testnet-004',
] as const;
const isPermissionlessRelease = (
  value: string,
): value is (typeof permissionlessReleases)[number] =>
  (permissionlessReleases as readonly string[]).includes(value);
const manifestStep = 'export-manifest';
const lasnaRpcFeeCap = 10n ** 18n;

type Options = {
  release: string;
  step: string;
  broadcast: boolean;
  operator: Address;
  approve?: () => Promise<boolean>;
  requestReserve?: (
    network: PooledNetwork,
    balance: bigint,
  ) => Promise<string | undefined>;
};
type Transaction = { account: Address; to?: Address; data: Hex; value: bigint };
type Services = {
  reportsRoot: string;
  readClient: (network: PooledNetwork) => PooledClient;
  connect: (network: PooledNetwork) => Promise<NetworkConnection>;
  estimateL1Fee?: (
    network: PaymentChain,
    transaction: Transaction,
  ) => Promise<bigint>;
};

type Intent = {
  chainId: number;
  deploymentId: Hex;
  operator: Address;
  step: string;
  nonce: number;
  inputHash: Hex;
  to: Address | null;
  value: string;
};

type LegacyCreation = {
  chainId: number;
  operator: string;
  deploymentId: string;
  address: string;
  nonce: number;
  inputHash: string;
  transactionHash: Hex;
  startBlock: string;
};

function requireCreationStep(step: string): CreationStep {
  if (!Object.hasOwn(creationSteps, step))
    throw new Error(`Unknown creation step ${step}`);
  return step as CreationStep;
}

async function confirmTransaction(
  client: PooledClient,
  intent: Intent,
  hash: Hex,
) {
  const [receipt, transaction] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.getTransaction({ hash }),
  ]);
  const destination = transaction.to ? getAddress(transaction.to) : null;
  const created =
    intent.to === null
      ? getContractAddress({
          from: intent.operator,
          nonce: BigInt(intent.nonce),
        })
      : null;
  if (
    receipt.status !== 'success' ||
    receipt.transactionHash !== hash ||
    transaction.blockHash !== receipt.blockHash ||
    transaction.nonce !== intent.nonce ||
    getAddress(transaction.from) !== intent.operator ||
    getAddress(receipt.from) !== intent.operator ||
    destination !== intent.to ||
    (receipt.to ? getAddress(receipt.to) : null) !== intent.to ||
    (receipt.contractAddress ? getAddress(receipt.contractAddress) : null) !==
      created ||
    transaction.value !== BigInt(intent.value) ||
    keccak256(transaction.input) !== intent.inputHash
  )
    throw new Error(
      `${intent.step}: receipt does not match the intended transaction on chain ${intent.chainId}`,
    );
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (block.hash !== receipt.blockHash)
    throw new Error(`${intent.step}: receipt is outside the canonical chain`);
  return receipt;
}

function guardedProvider(
  provider: EIP1193Provider,
  intent?: Intent,
  lasnaMaxFeePerGas?: bigint,
): EIP1193Provider {
  let submitted = false;
  return {
    request(request) {
      if (request.method === 'eth_sendRawTransaction')
        throw new Error('Expected Ignition to use the Hardhat Operator signer');
      if (request.method === 'eth_sendTransaction') {
        const [tx] = (request.params ?? []) as [
          {
            from: Address;
            to?: Address;
            data: Hex;
            value: Hex;
            nonce: Hex;
            gas: Hex;
            maxFeePerGas?: Hex;
          },
        ];
        if (
          !intent ||
          submitted ||
          getAddress(tx.from) !== intent.operator ||
          (tx.to ? getAddress(tx.to) : null) !== intent.to ||
          BigInt(tx.nonce) !== BigInt(intent.nonce) ||
          BigInt(tx.value) !== BigInt(intent.value) ||
          keccak256(tx.data) !== intent.inputHash
        )
          throw new Error(
            'Ignition submission differs from the approved step intent',
          );
        if (lasnaMaxFeePerGas !== undefined) {
          const fee =
            tx.maxFeePerGas === undefined ? undefined : BigInt(tx.maxFeePerGas);
          if (
            fee === undefined ||
            fee > lasnaMaxFeePerGas ||
            BigInt(tx.gas) * fee > lasnaRpcFeeCap
          )
            throw new Error('Ignition submission exceeds the Lasna fee cap');
        }
        submitted = true;
      }
      return provider.request(request);
    },
  };
}

export async function deployPooledTestnetStep(
  hre: HardhatRuntimeEnvironment,
  {
    release,
    step,
    broadcast,
    operator: requestedOperator,
    approve,
    requestReserve,
  }: Options,
  services?: Services,
) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(release))
    throw new Error(
      'Supply a release ID of 1–64 letters, digits, dashes or underscores',
    );
  const operator = pooledAddress(requestedOperator, 'Operator');
  const exportManifest = step === manifestStep;
  if (exportManifest && !isPermissionlessRelease(release))
    throw new Error(
      `${manifestStep} is available for ${permissionlessReleases.join(' or ')}`,
    );
  if (release !== adoptedRelease && step.endsWith('-merchant-vault'))
    throw new Error(
      'Create merchant vaults with the connected wallet in Treasury',
    );
  const creation = Object.hasOwn(creationSteps, step)
    ? creationSteps[requireCreationStep(step)]
    : undefined;
  const configuration = exportManifest
    ? 'verify-pool'
    : Object.hasOwn(configurationSteps, step)
      ? (step as keyof typeof configurationSteps)
      : undefined;
  if (!creation && !configuration)
    throw new Error(
      `Use --step with one of ${[...Object.keys(creationSteps), ...Object.keys(configurationSteps), manifestStep].join(', ')}`,
    );
  if (configuration === 'verify-pool' && broadcast)
    throw new Error(`${step} is read-only on-chain`);

  if (!services)
    await hre.tasks
      .getTask('build')
      .run({ noTests: true, defaultBuildProfile: 'production' });

  const chainId = (network: PooledNetwork) => testnetNetworks[network].chainId;
  const deploymentId = keccak256(
    stringToHex(`Reactive402/v0.2/${chainId('lasna')}/${operator}/${release}`),
  );
  const poolId = keccak256(stringToHex(`${deploymentId}/base-unichain`));
  const reports = join(
    services?.reportsRoot ?? join(import.meta.dirname, '../../../reports/v02'),
    release,
  );
  const deployments = join(hre.config.paths.ignition, 'deployments');
  const journal = (network: PooledNetwork, name: string) =>
    join(deployments, `${release}-${chainId(network)}-${name}`);
  const resolver = new HardhatArtifactResolver(hre.artifacts);
  const clients = new Map<PooledNetwork, Promise<PooledClient>>();
  async function openClient(network: PooledNetwork) {
    const client =
      services?.readClient(network) ??
      createPublicClient({
        transport: http(testnetRpc(testnetNetworks[network].rpcEnv), {
          retryCount: 0,
        }),
      });
    const actual = await client.getChainId();
    if (actual !== chainId(network))
      throw new Error(
        `${network}: expected chain ${chainId(network)}, got ${actual}`,
      );
    return client;
  }
  function client(network: PooledNetwork) {
    const existing = clients.get(network);
    if (existing) return existing;
    const pending = openClient(network);
    clients.set(network, pending);
    return pending;
  }
  function route(network: PaymentChain) {
    const entry = reference.chains.find(
      (entry) => entry.chainId === chainId(network),
    );
    if (!entry) throw new Error(`Missing network reference for ${network}`);
    return {
      token: pooledAddress(entry.token, 'USDC token'),
      callbackProxy: pooledAddress(entry.callbackProxy, 'callback proxy'),
    };
  }

  async function readIntent(directory: string) {
    const raw = await readOptional(join(directory, 'intent.json'));
    return raw === undefined ? undefined : (JSON.parse(raw) as Intent);
  }
  async function verifyJournal(
    network: PooledNetwork,
    name: string,
    intent: Intent,
  ) {
    const directory = journal(network, name);
    if (
      intent.chainId !== chainId(network) ||
      intent.step !== name ||
      intent.deploymentId !== deploymentId ||
      intent.operator !== operator
    )
      throw new Error(
        `${name}: release, chain, or signer differs from the journal`,
      );
    let hash: Hex | undefined;
    try {
      const transactions = await listTransactions(directory, resolver);
      if (transactions.length !== 1 || !isHash(transactions[0]?.txHash ?? ''))
        throw new Error('Expected exactly one recorded submission');
      hash = transactions[0]!.txHash as Hex;
      return await confirmTransaction(await client(network), intent, hash);
    } catch (cause) {
      throw new Error(
        `${name}: reconcile the receipt${hash ? ` for ${hash}` : ''} in ${directory} before retrying`,
        { cause },
      );
    }
  }
  async function requireStep(name: string) {
    if (!Object.hasOwn(configurationSteps, name) || name === 'verify-pool')
      throw new Error(`Unknown setup step ${name}`);
    const network = configurationSteps[name as keyof typeof configurationSteps];
    const intent = await readIntent(journal(network, name));
    if (!intent)
      throw new Error(`Confirm ${name} on chain ${chainId(network)} first`);
    return verifyJournal(network, name, intent);
  }

  const hasAutomator =
    release === 'pooled-testnet-003' || release === 'pooled-testnet-004';
  const context = {
    deploymentId,
    operator,
    poolId,
    hasAutomator,
    client,
    route,
    requireStep,
    chainId,
    correctiveOwner: () => {
      if (isPermissionlessRelease(release) && !process.env.MAKER)
        return operator;
      const owner = pooledAddress(process.env.MAKER, 'Corrective vault owner');
      if (release === adoptedRelease && owner === operator)
        throw new Error(
          'Legacy corrective vault owner and Operator must be distinct',
        );
      return owner;
    },
    confirmed: (name: string) =>
      confirmed(requireCreationStep(name)).then(({ address }) => address),
  };
  const creationPlans = new Map<
    CreationStep,
    ReturnType<typeof creationPlan>
  >();
  function creationPlan(name: CreationStep) {
    return (async () => {
      const { contract } = creationSteps[name];
      const args = await planCreation(name, context);
      const artifact = await hre.artifacts.readArtifact(contract);
      const abi: Abi = artifact.abi;
      return {
        args,
        contract,
        effect: `Deploy ${contract} with constructor inputs ${args.join(', ')}`,
        data: encodeDeployData({ abi, bytecode: artifact.bytecode, args }),
      };
    })();
  }
  function getCreationPlan(name: CreationStep) {
    const existing = creationPlans.get(name);
    if (existing) return existing;
    const pending = creationPlan(name);
    creationPlans.set(name, pending);
    return pending;
  }
  async function legacyRecord(name: CreationStep) {
    if (release !== adoptedRelease) return undefined;
    const pinned = !services && Object.hasOwn(legacyEvidence, name);
    const raw = pinned
      ? undefined
      : await readOptional(join(reports, `${name}.json`));
    const record = pinned
      ? legacyEvidence[name as keyof typeof legacyEvidence]
      : raw === undefined
        ? undefined
        : (JSON.parse(raw) as LegacyCreation);
    if (!record && adoptedSteps.some((step) => step === name))
      throw new Error(
        `${name}: missing creation receipt for adopted release ${release}`,
      );
    return record && { record, pinned };
  }

  const confirmedCreations = new Map<
    CreationStep,
    ReturnType<typeof verifyCreation>
  >();
  function confirmed(name: CreationStep) {
    const existing = confirmedCreations.get(name);
    if (existing) return existing;
    const pending = verifyCreation(name);
    confirmedCreations.set(name, pending);
    return pending;
  }
  async function verifyCreation(name: CreationStep) {
    const { network } = creationSteps[name];
    const [{ args, contract, data }, prior, reader] = await Promise.all([
      getCreationPlan(name),
      legacyRecord(name),
      client(network),
    ]);
    const expected = {
      chainId: chainId(network),
      deploymentId,
      operator,
      step: name,
      inputHash: keccak256(data),
      to: null,
      value: '0',
    };
    let receipt;
    if (prior) {
      const { record: legacy, pinned } = prior;
      if (
        legacy.chainId !== expected.chainId ||
        legacy.deploymentId !== deploymentId ||
        legacy.operator !== operator ||
        !isHash(legacy.inputHash) ||
        (!pinned && legacy.inputHash !== expected.inputHash) ||
        !isHash(legacy.transactionHash) ||
        !Number.isSafeInteger(legacy.nonce) ||
        legacy.nonce < 0
      )
        throw new Error(
          `${name}: reconcile the legacy creation inputs and receipt on chain ${expected.chainId}`,
        );
      receipt = await confirmTransaction(
        reader,
        { ...expected, nonce: legacy.nonce, inputHash: legacy.inputHash },
        legacy.transactionHash,
      );
      if (
        getAddress(receipt.contractAddress!) !== getAddress(legacy.address) ||
        String(receipt.blockNumber) !== legacy.startBlock
      )
        throw new Error(
          `${name}: legacy receipt does not match its recorded address or block`,
        );
    } else {
      const intent = await readIntent(journal(network, name));
      if (!intent)
        throw new Error(`Confirm ${name} on chain ${expected.chainId} first`);
      assertInputs(intent, expected);
      receipt = await verifyJournal(network, name, intent);
    }
    const address = pooledAddress(
      receipt.contractAddress ?? undefined,
      contract,
    );
    await verifyCreationIdentity(reader, contract, address, args);
    return { address, receipt, contract, legacy: prior !== undefined };
  }

  async function writeManifest() {
    const [coordinator, register, ...routes] = await Promise.all([
      confirmed('coordinator'),
      confirmed('share-register'),
      ...(['base', 'unichain'] as const).map(async (label) => {
        const network = label === 'base' ? 'baseSepolia' : 'unichainSepolia';
        const [router, poolVault, correctiveVault] = await Promise.all([
          confirmed(`${label}-router`),
          confirmed(`${label}-pool-vault`),
          confirmed(`${label}-corrective-vault`),
        ]);
        return {
          chainId: chainId(network),
          startBlock: String(router.receipt.blockNumber),
          ...route(network),
          decimals: 6,
          router: router.address,
          poolVault: poolVault.address,
          correctiveVault: correctiveVault.address,
          merchantVaults: [],
        };
      }),
    ] as const);
    const mandates = await (
      await client('lasna')
    ).readContract({
      abi: pooledAbis.PooledCoordinator,
      address: coordinator.address,
      functionName: 'mandates',
    });
    const automator = hasAutomator ? await confirmed('automator') : null;
    const manifest: PooledDeployment = {
      protocolVersion: '0.2',
      release: release as (typeof permissionlessReleases)[number],
      deploymentId,
      operator,
      coordinator: {
        chainId: chainId('lasna'),
        address: coordinator.address,
        ...(automator && { automator: automator.address }),
        startBlock: String(coordinator.receipt.blockNumber),
        mandates,
        system,
      },
      pool: { poolId, shareRegister: register.address },
      merchants: [],
      providers: [],
      correctiveParticipant: correctiveIdentity(context),
      routes,
    };
    const file = join(reports, 'deployment.json');
    await mkdir(reports, { recursive: true });
    await writeAtomic(file, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote verified service manifest ${file}`);
  }

  const connectionCache = new Map<
    PooledNetwork,
    Awaited<ReturnType<typeof openSigner>>
  >();
  const connections: NetworkConnection[] = [];
  async function openSigner(network: PooledNetwork) {
    const connection = await (services?.connect(network) ??
      hre.network.create({ network }));
    if (!services) connections.push(connection);
    const actual = Number(
      await connection.provider.request({ method: 'eth_chainId' }),
    );
    if (actual !== chainId(network))
      throw new Error(`${network}: signer RPC has wrong chain ${actual}`);
    const accounts = (await connection.provider.request({
      method: 'eth_accounts',
    })) as string[];
    if (!accounts.some((account) => getAddress(account) === operator))
      throw new Error(
        `${network}: deployment signer does not match Operator ${operator}`,
      );
    return { connection, accounts };
  }
  async function runIgnition(
    network: PooledNetwork,
    directory: string,
    ignitionModule: IgnitionModule<
      string,
      string,
      IgnitionModuleResult<string>
    >,
    intent?: Intent,
    lasnaMaxFeePerGas?: bigint,
  ) {
    const signer = connectionCache.get(network) ?? (await openSigner(network));
    connectionCache.set(network, signer);
    const { connection, accounts } = signer;
    const result = await deploy({
      ignitionModule,
      deploymentParameters: {},
      artifactResolver: resolver,
      provider: guardedProvider(connection.provider, intent, lasnaMaxFeePerGas),
      deploymentDir: directory,
      defaultSender: operator,
      accounts,
      disableFeeBumping: true,
      ...(network === 'lasna' && { maxPriorityFeePerGas: 1n }),
      ...(lasnaMaxFeePerGas !== undefined && {
        maxFeePerGas: lasnaMaxFeePerGas,
      }),
    });
    if (result.type !== DeploymentResultType.SUCCESSFUL_DEPLOYMENT)
      throw new Error(errorDeploymentResultToExceptionMessage(result));
  }

  async function attach(
    name: CreationStep,
    verified: Awaited<ReturnType<typeof verifyCreation>>,
  ) {
    if (!verified.legacy) return;
    const { network } = creationSteps[name];
    const directory = journal(network, name + '-adopt');
    await runIgnition(
      network,
      directory,
      pooledAttachment(verified.contract, verified.address),
    );
    const transactions = await listTransactions(directory, resolver);
    if (transactions.length !== 0)
      throw new Error(`${name}: adoption journal contains transactions`);
  }

  const unlock = broadcast
    ? await new MultiProcessMutex(
        join(deployments, '.testnet-deploy'),
      ).acquire()
    : undefined;
  try {
    const lasna = await client('lasna');
    const code = await lasna.getCode({ address: system });
    if (!code || code === '0x')
      throw new Error('Lasna Omni system code missing');
    console.log(`Release ${release}, deployment ID ${deploymentId}`);
    if (step === 'register-pool' && release === adoptedRelease) {
      // Validate all six chain-specific receipts before any setup begins.
      for (const name of adoptedSteps) {
        const verified = await confirmed(name);
        console.log(
          `${name} on chain ${chainId(creationSteps[name].network)}: ${verified.address} in ${verified.receipt.transactionHash}`,
        );
      }
    }

    const network = creation?.network ?? configurationSteps[configuration!];
    const id = chainId(network);
    const reader = await client(network);
    const name = network === 'lasna' ? 'Lasna' : rollups[network].name;
    console.log(`${name} (${id}), Operator ${operator}`);
    const directory = journal(network, step);
    const previous = await readIntent(directory);
    const creationStep = creation ? requireCreationStep(step) : undefined;
    const creationInput = creationStep
      ? await getCreationPlan(creationStep)
      : undefined;
    let reserveAmount = previous?.value;
    if (
      requestReserve &&
      configuration?.endsWith('-reserve') &&
      reserveAmount === undefined &&
      process.env[reserveVariables[network]] === undefined
    ) {
      reserveAmount = await requestReserve(
        network,
        await reader.getBalance({ address: operator }),
      );
      if (reserveAmount === undefined) return;
    }
    const config = configuration
      ? await planConfiguration(configuration, { ...context, reserveAmount })
      : undefined;
    if (exportManifest) await writeManifest();
    if (!creationInput && !config) return;

    const value = config?.value ?? 0n;
    const to = config?.target ? getAddress(config.target) : undefined;
    const data =
      creationInput?.data ??
      encodeFunctionData({
        abi: (await hre.artifacts.readArtifact(config!.contract)).abi,
        functionName: config!.method,
        args: config!.args,
      });
    const expected = {
      chainId: id,
      step,
      deploymentId,
      operator,
      inputHash: keccak256(data),
      to: to ?? null,
      value: String(value),
    };
    if (previous) assertInputs(previous, expected);
    if (creationStep && (previous || (await legacyRecord(creationStep)))) {
      const verified = await confirmed(creationStep);
      if (verified.legacy)
        console.log(`Attach existing ${verified.contract} ${verified.address}`);
      if (broadcast) await attach(creationStep, verified);
      reportReceipt(name, verified.receipt, verified.address);
      return verified.receipt;
    }
    console.log(creationInput?.effect ?? config!.effect);
    if (previous) {
      const receipt = await verifyJournal(network, step, previous);
      reportReceipt(name, receipt);
      return receipt;
    }
    if ((await readOptional(join(directory, 'journal.jsonl'))) !== undefined)
      throw new Error(
        `${step}: reconcile the Ignition journal missing its transaction intent`,
      );

    await config?.check?.();
    const transaction: Transaction = {
      account: operator,
      ...(to && { to }),
      data,
      value,
    };
    const [gas, price, balance, l1Fee] = await Promise.all([
      reader.estimateGas(transaction),
      reader.getGasPrice(),
      reader.getBalance({ address: operator }),
      network === 'lasna'
        ? 0n
        : (services?.estimateL1Fee?.(network, transaction) ??
          estimateL1Fee(reader, { ...transaction, chain: rollups[network] })),
    ]);
    console.log(
      `${gas} gas estimated, ${price} wei/gas quoted, ${balance} wei available`,
    );
    const lasnaMaxFeePerGas =
      network === 'lasna' ? price + price / 10n + 1n : undefined;
    const estimatedMaxFee = gas * (lasnaMaxFeePerGas ?? price);
    if (lasnaMaxFeePerGas !== undefined) {
      console.log(
        `${lasnaMaxFeePerGas} wei/gas maximum, ${estimatedMaxFee} wei estimated fee ceiling`,
      );
      if (estimatedMaxFee > lasnaRpcFeeCap)
        throw new Error('Deployment exceeds the Lasna RPC transaction fee cap');
    }
    if (network !== 'lasna') console.log(`${l1Fee} wei estimated L1 data fee`);
    if (value > 0n)
      console.log(
        `${value} wei reserve deposit, separate from transaction fees`,
      );
    if (balance < value + estimatedMaxFee + l1Fee)
      throw new Error(
        'Operator balance is below the quoted value and transaction fees',
      );
    if (!broadcast) return;
    if (approve && !(await approve())) return;

    // Check the signer and nonce before recording an intent that blocks automatic retry.
    connectionCache.set(network, await openSigner(network));
    if (step === 'register-pool' && release === adoptedRelease)
      for (const name of adoptedSteps)
        await attach(name, await confirmed(name));
    const [nonce, pending] = await Promise.all([
      reader.getTransactionCount({ address: operator, blockTag: 'latest' }),
      reader.getTransactionCount({ address: operator, blockTag: 'pending' }),
    ]);
    if (nonce !== pending)
      throw new Error(
        `${name}: reconcile pending Operator transactions before broadcasting`,
      );
    await mkdir(directory, { recursive: true });
    const intent = { ...expected, nonce };
    await writeAtomic(
      join(directory, 'intent.json'),
      JSON.stringify(intent, null, 2) + '\n',
    );
    const module = creationInput
      ? pooledCreation(creationInput.contract, creationInput.args)
      : pooledConfiguration(
          config!.contract,
          to!,
          config!.method,
          config!.args,
          value,
        );
    try {
      await runIgnition(network, directory, module, intent, lasnaMaxFeePerGas);
    } catch (cause) {
      throw new Error(
        `${step}: Ignition stopped. Reconcile the receipt in ${directory} before retrying`,
        { cause },
      );
    }
    const verified = creationStep ? await confirmed(creationStep) : undefined;
    const receipt =
      verified?.receipt ?? (await verifyJournal(network, step, intent));
    reportReceipt(name, receipt, verified?.address);
    return receipt;
  } finally {
    await Promise.allSettled(
      connections.map((connection) => connection.close()),
    );
    await unlock?.();
  }
}

function assertInputs(intent: Intent, expected: Omit<Intent, 'nonce'>) {
  if (
    intent.chainId !== expected.chainId ||
    intent.step !== expected.step ||
    intent.deploymentId !== expected.deploymentId ||
    intent.operator !== expected.operator ||
    intent.inputHash !== expected.inputHash ||
    intent.to !== expected.to ||
    intent.value !== expected.value
  )
    throw new Error(
      `${expected.step}: inputs differ from the journal. Reconcile the receipt before retrying`,
    );
}

function reportReceipt(
  name: string,
  receipt: { transactionHash: Hex; blockNumber: bigint },
  address?: Address,
) {
  console.log(
    `${name}: confirmed ${receipt.transactionHash} in block ${receipt.blockNumber}${address ? `, contract ${address}` : ''}`,
  );
}
