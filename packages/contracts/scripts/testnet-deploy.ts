import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { HardhatArtifactResolver } from '@nomicfoundation/hardhat-ignition/helpers';
import { MultiProcessMutex } from '@nomicfoundation/hardhat-utils/synchronization';
import {
  listTransactions,
  TransactionStatus,
} from '@nomicfoundation/ignition-core';
import type { HardhatRuntimeEnvironment } from 'hardhat/types/hre';
import type { NetworkConnection } from 'hardhat/types/network';
import {
  type Address,
  getAddress,
  isAddress,
  isHash,
  zeroAddress,
  encodeDeployData,
  parseAbi,
  keccak256,
} from 'viem';
import reference from '../../../docs/network-reference.json' with { type: 'json' };
import Coordinator from '../ignition/modules/Coordinator.js';
import Router from '../ignition/modules/Router.js';

import { readOptional, writeAtomic } from './testnet-files.js';
import { deployPooledTestnetStep } from './pooled-testnet-deploy.js';
import { runPooledOperatorSetup } from './pooled-testnet-run.js';
import { testnetNetworks, testnetRpc } from './testnet-networks.js';

type Roles = { operator: Address; merchant: Address; maker: Address };
type Options = { release: string; broadcast: boolean; roles: Roles };
const system = '0x8888888888888888888888888888888888888888';
const decimalsAbi = parseAbi(['function decimals() view returns (uint8)']);
const releasePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function address(value: string | undefined, label: string): Address {
  if (!value || !isAddress(value) || value.toLowerCase() === zeroAddress)
    throw new Error(`Invalid ${label} address`);
  return getAddress(value);
}

export async function deployTestnet(
  hre: HardhatRuntimeEnvironment,
  options: Options,
) {
  const { release, broadcast } = options;
  if (!releasePattern.test(release))
    throw new Error(
      'Supply a release ID of 1–64 letters, digits, dashes or underscores',
    );
  const roles = {
    operator: address(options.roles.operator, 'operator'),
    merchant: address(options.roles.merchant, 'merchant'),
    maker: address(options.roles.maker, 'maker'),
  };
  if (roles.merchant === roles.maker)
    throw new Error('Merchant and maker must be distinct');

  const deployments = join(hre.config.paths.ignition, 'deployments');
  const releaseDir = join(deployments, release);
  const resolver = new HardhatArtifactResolver(hre.artifacts);
  const [coordinatorArtifact, routerArtifact] = await Promise.all([
    hre.artifacts.readArtifact('Coordinator'),
    hre.artifacts.readArtifact('Router'),
  ]);
  const binding = JSON.stringify({
    roles,
    networks: testnetNetworks,
    reference,
    bytecode: {
      coordinator: keccak256(coordinatorArtifact.bytecode),
      router: keccak256(routerArtifact.bytecode),
    },
  });
  const bindingPath = join(releaseDir, 'inputs.json');

  const connections: NetworkConnection[] = [];
  async function connect(name: keyof typeof testnetNetworks) {
    const { chainId } = testnetNetworks[name];
    const connection = await hre.network.create({ network: name });
    connections.push(connection);
    const client = await connection.viem.getPublicClient();
    const actual = await client.getChainId();
    if (actual !== chainId)
      throw new Error(`${name}: expected chain ${chainId}, got ${actual}`);
    const signers = await connection.viem.getWalletClients();
    if (
      !signers.some(
        (wallet) => getAddress(wallet.account.address) === roles.operator,
      )
    )
      throw new Error(`${name}: deployment signer does not match OPERATOR`);
    const id = `${release}-${chainId}`;
    const journalDir = join(deployments, id);
    return { name, chainId, connection, client, id, journalDir };
  }

  async function estimate(
    network: Awaited<ReturnType<typeof connect>>,
    data: `0x${string}`,
    provisional = false,
  ) {
    if (
      (await readOptional(join(network.journalDir, 'journal.jsonl'))) !==
      undefined
    ) {
      console.log(`${network.name}: existing Ignition journal will be reused`);
      return;
    }
    const [gas, price, balance] = await Promise.all([
      network.client.estimateGas({ account: roles.operator, data }),
      network.client.getGasPrice(),
      network.client.getBalance({ address: roles.operator }),
    ]);
    console.log(
      `${network.name}: ${provisional ? 'provisional ' : ''}${gas} gas, ${price} wei/gas, ${balance} wei available`,
    );
    if (balance < gas * price)
      throw new Error(
        `${network.name}: operator balance is below the estimated deployment fee`,
      );
  }

  async function receipt(
    network: Awaited<ReturnType<typeof connect>>,
    deployed: Address,
  ) {
    const transactions = await listTransactions(network.journalDir, resolver);
    const tx = transactions.find(
      (entry) =>
        entry.status === TransactionStatus.SUCCESS &&
        entry.address?.toLowerCase() === deployed.toLowerCase(),
    );
    if (!tx || !isHash(tx.txHash))
      throw new Error(`${network.name}: deployment transaction missing`);
    const mined = await network.client.getTransactionReceipt({
      hash: tx.txHash,
    });
    if (
      mined.status !== 'success' ||
      mined.contractAddress?.toLowerCase() !== deployed.toLowerCase()
    )
      throw new Error(
        `${network.name}: deployment receipt does not match ${deployed}`,
      );
    return {
      address: deployed,
      transactionHash: tx.txHash,
      startBlock: mined.blockNumber.toString(),
    };
  }

  const coordinatorData = encodeDeployData({
    abi: coordinatorArtifact.abi,
    bytecode: coordinatorArtifact.bytecode,
    args: [roles.merchant, roles.maker, roles.operator],
  });
  const coordinatorChainId = testnetNetworks.lasna.chainId;
  function routerData(
    chain: { callbackProxy: Address; token: Address },
    coordinator: Address,
  ) {
    return encodeDeployData({
      abi: routerArtifact.abi,
      bytecode: routerArtifact.bytecode,
      args: [
        chain.callbackProxy,
        coordinator,
        BigInt(coordinatorChainId),
        chain.token,
        roles.merchant,
        roles.maker,
        roles.operator,
      ],
    });
  }
  const unlock = broadcast
    ? await new MultiProcessMutex(
        join(deployments, '.testnet-deploy'),
      ).acquire()
    : undefined;
  try {
    const existingBinding = await readOptional(bindingPath);
    if (existingBinding !== undefined && existingBinding !== binding)
      throw new Error(
        'Release inputs or bytecode changed. Choose a new release ID.',
      );
    const lasna = await connect('lasna');
    if (!(await lasna.client.getCode({ address: system })))
      throw new Error('Lasna system contract has no bytecode');

    const routes = [];
    for (const name of [
      'baseSepolia',
      'ethereumSepolia',
      'unichainSepolia',
    ] as const) {
      const network = await connect(name);
      const record = reference.chains.find(
        (chain) => chain.chainId === network.chainId,
      );
      if (!record) throw new Error(`Missing network reference for ${name}`);
      const token = address(record.token, `${name} token`);
      const callbackProxy = address(
        record.callbackProxy,
        `${name} callback proxy`,
      );
      const [tokenCode, proxyCode] = await Promise.all([
        network.client.getCode({ address: token }),
        network.client.getCode({ address: callbackProxy }),
      ]);
      if (!tokenCode || !proxyCode)
        throw new Error(`${name}: token or proxy has no bytecode`);
      if (
        (await network.client.readContract({
          address: token,
          abi: decimalsAbi,
          functionName: 'decimals',
        })) !== 6
      )
        throw new Error(`${name}: expected six USDC decimals`);
      routes.push({
        network,
        record,
        token,
        callbackProxy,
        rpcEnv: testnetNetworks[name].rpcEnv,
      });
    }

    await estimate(lasna, coordinatorData);
    for (const route of routes)
      await estimate(route.network, routerData(route, roles.operator), true);
    if (!broadcast) return;
    if (existingBinding === undefined) {
      await mkdir(releaseDir, { recursive: true });
      await writeAtomic(bindingPath, binding);
    }

    const { coordinator } = await lasna.connection.ignition.deploy(
      Coordinator,
      {
        parameters: { CoordinatorDeployment: roles },
        defaultSender: roles.operator,
        deploymentId: lasna.id,
      },
    );
    const deployed = await receipt(lasna, coordinator.address);
    console.log(`${lasna.name}: coordinator ${deployed.address}`);

    const chains = [];
    for (const route of routes) {
      const { network, record, token, callbackProxy, rpcEnv } = route;
      await estimate(network, routerData(route, deployed.address));
      const { router } = await network.connection.ignition.deploy(Router, {
        parameters: {
          RouterDeployment: {
            ...roles,
            coordinator: deployed.address,
            coordinatorChainId: BigInt(coordinatorChainId),
            token,
            callbackProxy,
          },
        },
        defaultSender: roles.operator,
        deploymentId: network.id,
      });
      const result = await receipt(network, router.address);
      console.log(`${network.name}: router ${result.address}`);
      chains.push({
        ...record,
        token,
        callbackProxy,
        rpcEnv,
        router: result.address,
        startBlock: result.startBlock,
        transactionHash: result.transactionHash,
      });
    }
    const manifest = {
      release,
      ...roles,
      coordinatorChainId,
      coordinator: deployed.address,
      coordinatorStartBlock: deployed.startBlock,
      coordinatorTransactionHash: deployed.transactionHash,
      chains,
    };
    const destination = join(releaseDir, 'contracts.json');
    await writeAtomic(destination, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`Deployment manifest: ${destination}`);
    return manifest;
  } finally {
    await Promise.allSettled(
      connections.map((connection) => connection.close()),
    );
    await unlock?.();
  }
}

export default async function deployTask(
  {
    release,
    broadcast,
    profile,
    step,
  }: { release: string; broadcast: boolean; profile: string; step: string },
  hre: HardhatRuntimeEnvironment,
) {
  if (profile === 'v0.2') {
    const operator = address(process.env.OPERATOR, 'Operator');
    if (step === 'operator-setup') {
      if (!broadcast)
        throw new Error('Use --broadcast for interactive operator-setup');
      return runPooledOperatorSetup(hre, { release, operator });
    }
    return deployPooledTestnetStep(hre, {
      release,
      broadcast,
      step,
      operator,
    });
  }
  if (profile !== 'v0.1')
    throw new Error('Use --profile v0.1 or --profile v0.2');
  if (step !== 'coordinator') throw new Error('--step requires --profile v0.2');
  for (const { rpcEnv } of Object.values(testnetNetworks)) testnetRpc(rpcEnv);
  const roles = {
    operator: address(process.env.OPERATOR, 'operator'),
    merchant: address(process.env.MERCHANT, 'merchant'),
    maker: address(process.env.MAKER, 'maker'),
  };
  await hre.tasks
    .getTask('build')
    .run({ noTests: true, defaultBuildProfile: 'production' });
  await deployTestnet(hre, { release, broadcast, roles });
}
