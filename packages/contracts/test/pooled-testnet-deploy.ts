import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HardhatArtifactResolver } from '@nomicfoundation/hardhat-ignition/helpers';
import ignitionViem from '@nomicfoundation/hardhat-ignition-viem';
import { listTransactions } from '@nomicfoundation/ignition-core';
import { parsePooledDeployment } from '@reactive402/shared/pooled';
import { config, network } from 'hardhat';
import { createHardhatRuntimeEnvironment } from 'hardhat/hre';
import type { NetworkConnection } from 'hardhat/types/network';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  getAddress,
  keccak256,
  parseEventLogs,
  stringToHex,
  type Address,
  type Hex,
} from 'viem';
import reference from '../../../docs/network-reference.json' with { type: 'json' };
import { deployPooledTestnetStep } from '../scripts/pooled-testnet-deploy.js';
import { testnetNetworks } from '../scripts/testnet-networks.js';

const names = ['lasna', 'baseSepolia', 'unichainSepolia'] as const;
type NetworkName = (typeof names)[number];
const systemAddress = '0x8888888888888888888888888888888888888888';
const legacyRelease = 'pooled-testnet-001';
const prefixes = { baseSepolia: 'base', unichainSepolia: 'unichain' } as const;

function networkAddress(name: Exclude<NetworkName, 'lasna'>) {
  const entry = reference.chains.find(
    ({ chainId }) => chainId === testnetNetworks[name].chainId,
  );
  assert(entry);
  return {
    token: getAddress(entry.token),
    callbackProxy: getAddress(entry.callbackProxy),
  };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(
    join(tmpdir(), 'reactive402-pooled-ignition-'),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const hre = await createHardhatRuntimeEnvironment(
    {
      plugins: [ignitionViem],
      paths: { ignition: directory, artifacts: config.paths.artifacts },
    },
    {},
    config.paths.root,
  );
  const chains = new Map<NetworkName, NetworkConnection>();
  for (const name of names) {
    const chain = await network.create({
      network: 'hardhatMainnet',
      override: { chainId: testnetNetworks[name].chainId },
    });
    chains.set(name, chain);
    t.after(() => chain.close());

    const testClient = await chain.viem.getTestClient();
    const client = await chain.viem.getPublicClient();
    const [operator, maker] = await chain.viem.getWalletClients();
    assert(operator && maker);
    if (name === 'lasna') {
      const system = await chain.viem.deployContract('CoordinatorSystem', [], {
        client: { wallet: maker },
      });
      const code = await client.getCode({ address: system.address });
      assert(code);
      await testClient.setCode({ address: systemAddress, bytecode: code });
      await testClient.setNonce({
        address: operator.account.address,
        nonce: 4,
      });
    } else {
      const { token, callbackProxy } = networkAddress(name);
      const tokenFixture = await chain.viem.deployContract(
        'AuthorizationToken',
        [],
        {
          client: { wallet: maker },
        },
      );
      const proxyFixture = await chain.viem.deployContract(
        'RouterTestProxy',
        [],
        {
          client: { wallet: maker },
        },
      );
      const [tokenCode, proxyCode] = await Promise.all([
        client.getCode({ address: tokenFixture.address }),
        client.getCode({ address: proxyFixture.address }),
      ]);
      assert(tokenCode && proxyCode);
      await testClient.setCode({ address: token, bytecode: tokenCode });
      await testClient.setCode({ address: callbackProxy, bytecode: proxyCode });
    }
  }

  const chain = (name: NetworkName) => chains.get(name)!;
  const readClient = (name: NetworkName) =>
    createPublicClient({
      cacheTime: 0,
      transport: custom(chain(name).provider, { retryCount: 0 }),
    });
  const [operatorWallet, makerWallet] =
    await chain('lasna').viem.getWalletClients();
  assert(operatorWallet && makerWallet);
  const operator = getAddress(operatorWallet.account.address);
  const maker = getAddress(makerWallet.account.address);
  const l1Quotes: NetworkName[] = [];
  const reportsRoot = join(directory, 'reports');

  const services = {
    reportsRoot,
    readClient,
    connect: async (name: NetworkName) => chain(name),
    estimateL1Fee: async (name: NetworkName) => {
      l1Quotes.push(name);
      return 1n;
    },
  };
  const run = (
    release: string,
    step: string,
    broadcast = true,
    override: Partial<typeof services> = {},
    approval?: () => Promise<boolean>,
  ) =>
    deployPooledTestnetStep(
      hre,
      {
        release,
        step,
        broadcast,
        operator,
        ...(approval && { approve: approval }),
      },
      { ...services, ...override },
    );
  const nonce = () =>
    Promise.all(
      names.map((name) =>
        readClient(name).getTransactionCount({ address: operator }),
      ),
    );
  const journalDir = (release: string, name: NetworkName, step: string) =>
    join(
      directory,
      'deployments',
      `${release}-${testnetNetworks[name].chainId}-${step}`,
    );
  const journal = (release: string, name: NetworkName, step: string) =>
    join(journalDir(release, name, step), 'journal.jsonl');
  async function transaction(release: string, name: NetworkName, step: string) {
    const entries = await listTransactions(
      journalDir(release, name, step),
      new HardhatArtifactResolver(hre.artifacts),
    );
    assert.equal(entries.length, 1, step);
    const [entry] = entries;
    assert(entry);
    const receipt = await readClient(name).getTransactionReceipt({
      hash: entry.txHash as Hex,
    });
    assert.equal(receipt.status, 'success', step);
    assert.equal(getAddress(receipt.from), operator);
    return receipt;
  }
  async function broadcast(release: string, name: NetworkName, step: string) {
    const before = await nonce();
    await run(release, step);
    assert.deepEqual(
      await nonce(),
      before.map((value, index) => value + Number(names[index] === name)),
      step,
    );
    return transaction(release, name, step);
  }
  return {
    chain,
    readClient,
    operator,
    maker,
    l1Quotes,
    reportsRoot,
    services,
    run,
    nonce,
    journal,
    transaction,
    broadcast,
  };
}

function setInputs(t: TestContext, inputs: Record<string, string>) {
  for (const [key, value] of Object.entries(inputs)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

async function legacyDeploy(f: Awaited<ReturnType<typeof fixture>>) {
  const deploymentId = keccak256(
    stringToHex(
      `Reactive402/v0.2/${testnetNetworks.lasna.chainId}/${f.operator}/${legacyRelease}`,
    ),
  );
  const poolId = keccak256(stringToHex(`${deploymentId}/base-unichain`));
  const lasna = f.chain('lasna');
  const path = join(f.reportsRoot, legacyRelease);
  await mkdir(path, { recursive: true });

  async function record(
    name: NetworkName,
    step: string,
    address: Address,
    details = {},
  ) {
    const client = f.readClient(name);
    const block = await client.getBlock({ includeTransactions: true });
    const [tx] = block.transactions;
    assert(tx);
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    assert.equal(getAddress(receipt.contractAddress!), getAddress(address));
    const filename = join(path, `${step}.json`);
    await writeFile(
      filename,
      JSON.stringify({
        inputHash: keccak256(tx.input),
        nonce: tx.nonce,
        transactionHash: tx.hash,
        chainId: testnetNetworks[name].chainId,
        deploymentId,
        operator: f.operator,
        address,
        startBlock: String(receipt.blockNumber),
        ...details,
      }),
    );
    return filename;
  }

  // Seed receipts from manual creations so adoption starts without any
  // Ignition transaction history.
  const coordinator = await lasna.viem.deployContract('PooledCoordinator', [
    deploymentId,
    f.operator,
  ]);
  await record('lasna', 'coordinator', coordinator.address, {
    mandates: await coordinator.read.mandates(),
  });
  const register = await lasna.viem.deployContract('PoolShareRegister', [
    coordinator.address,
    poolId,
    [
      BigInt(testnetNetworks.baseSepolia.chainId),
      BigInt(testnetNetworks.unichainSepolia.chainId),
    ],
  ]);
  await record('lasna', 'share-register', register.address, { poolId });

  const routes = await Promise.all(
    (['baseSepolia', 'unichainSepolia'] as const).map(async (name) => {
      const { token, callbackProxy } = networkAddress(name);
      const chain = f.chain(name);
      const router = await chain.viem.deployContract('PooledRouter', [
        deploymentId,
        BigInt(testnetNetworks.lasna.chainId),
        coordinator.address,
        token,
        callbackProxy,
        f.operator,
      ]);
      await record(name, `${prefixes[name]}-router`, router.address, {
        token,
        callbackProxy,
      });
      const vault = await chain.viem.deployContract('PoolVault', [
        router.address,
        poolId,
      ]);
      const vaultFile = await record(
        name,
        `${prefixes[name]}-pool-vault`,
        vault.address,
        { token, callbackProxy, router: router.address, poolId },
      );
      return { router, vault, vaultFile };
    }),
  );
  return { coordinator, register, poolId, routes };
}

async function verifyInitialSnapshots(
  f: Awaited<ReturnType<typeof fixture>>,
  release: string,
  coordinatorAddress: Address,
) {
  const lasna = f.chain('lasna');
  const coordinator = await lasna.viem.getContractAt(
    'PooledCoordinator',
    coordinatorAddress,
  );
  const system = await lasna.viem.getContractAt(
    'CoordinatorSystem',
    systemAddress,
  );
  const requests = [];
  for (const name of ['baseSepolia', 'unichainSepolia'] as const) {
    for (const kind of ['pool', 'corrective']) {
      await f.broadcast(
        release,
        'lasna',
        `bind-${prefixes[name]}-${kind}-vault`,
      );
      const request = await system.read.lastRequest();
      assert.equal(request.chainId, BigInt(testnetNetworks[name].chainId));
      requests.push({ name, kind, request });
    }
  }
  await assert.rejects(
    f.run(release, 'verify-pool', false),
    /pending.*snapshot/i,
  );

  for (const [index, { name, kind, request }] of requests.entries()) {
    const client = f.readClient(name);
    const chain = f.chain(name);
    const testClient = await chain.viem.getTestClient();
    await testClient.impersonateAccount({ address: coordinatorAddress });
    await testClient.setBalance({
      address: coordinatorAddress,
      value: 10n ** 18n,
    });
    const proxy = await chain.viem.getContractAt(
      'RouterTestProxy',
      networkAddress(name).callbackProxy,
    );
    const router = await chain.viem.getContractAt(
      'PooledRouter',
      request.recipient,
    );
    const callback = decodeFunctionData({
      abi: router.abi,
      data: request.payload,
    });
    assert.equal(callback.functionName, 'snapshot');
    const [, vault, generation] = callback.args;
    const token = await chain.viem.getContractAt(
      'AuthorizationToken',
      networkAddress(name).token,
    );
    const cash = BigInt(index + 1) * 1_000_000n;
    const mint = await token.write.mint([vault, cash]);
    assert.equal(
      (await client.getTransactionReceipt({ hash: mint })).status,
      'success',
    );
    if (index === 0)
      await assert.rejects(
        proxy.write.deliver([request.recipient, request.payload]),
        /Unauthorized/i,
      );
    const hash = await proxy.write.deliver(
      [request.recipient, request.payload],
      {
        account: coordinatorAddress,
      },
    );
    const receipt = await client.getTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    const [log] = parseEventLogs({
      abi: router.abi,
      eventName: 'Evidence',
      logs: receipt.logs,
    });
    assert(log);
    const [signature, ...topics] = log.topics;
    assert(signature && topics.length === 0);
    const evidence = {
      chainId: request.chainId,
      contractAddress: log.address,
      topic0: BigInt(signature),
      topic1: 0n,
      topic2: 0n,
      topic3: 0n,
      data: log.data,
      blockNumber: receipt.blockNumber,
      blockHash: BigInt(receipt.blockHash),
      txHash: BigInt(receipt.transactionHash),
      logIndex: BigInt(log.logIndex),
      opCode: 1n,
    };
    if (index === 0) {
      await assert.rejects(
        coordinator.write.react([evidence]),
        /NotAuthorized/i,
      );
      const unichain = BigInt(testnetNetworks.unichainSepolia.chainId);
      await system.write.relay([
        coordinatorAddress,
        { ...evidence, chainId: unichain },
      ]);
      assert.equal(
        (await coordinator.read.observation([unichain, log.args.vault]))[0],
        false,
      );
    }
    await system.write.relay([coordinatorAddress, evidence]);
    const observation = await coordinator.read.observation([
      request.chainId,
      vault,
    ]);
    assert.deepEqual(observation.slice(0, 4), [
      true,
      cash,
      kind === 'corrective' ? cash : 0n,
      generation,
    ]);
  }
  const before = await f.nonce();
  await f.run(release, 'verify-pool', false);
  assert.deepEqual(await f.nonce(), before);
}

void test(
  'pooled testnet adopts all six chain-specific creation receipts before Lasna setup',
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture(t);
    const { coordinator, register, poolId, routes } = await legacyDeploy(f);
    const [base, uni] = routes;
    assert(base && uni);
    assert.equal(base.router.address, uni.router.address);
    assert.equal(base.vault.address, uni.vault.address);

    const before = await f.nonce();
    const unichainVaultRecord = await readFile(uni.vaultFile, 'utf8');
    await writeFile(uni.vaultFile, await readFile(base.vaultFile, 'utf8'));
    await assert.rejects(
      f.run(legacyRelease, 'register-pool', false),
      /1301|chain/i,
    );
    assert.deepEqual(await f.nonce(), before);
    await writeFile(uni.vaultFile, unichainVaultRecord);

    await f.run(legacyRelease, 'register-pool', false);
    for (const [name, step] of [
      ['lasna', 'coordinator'],
      ['lasna', 'share-register'],
      ['baseSepolia', 'base-router'],
      ['unichainSepolia', 'unichain-router'],
      ['baseSepolia', 'base-pool-vault'],
      ['unichainSepolia', 'unichain-pool-vault'],
    ] as const) {
      await f.run(legacyRelease, step);
      const adoption = await readFile(
        f.journal(legacyRelease, name, `${step}-adopt`),
        'utf8',
      );
      assert.match(adoption, /"type":"CONTRACT_AT_EXECUTION_STATE_INITIALIZE"/);
      assert.doesNotMatch(adoption, /"type":"TRANSACTION_SEND"/);
    }
    assert.deepEqual(await f.nonce(), before);

    const receipt = await f.broadcast(legacyRelease, 'lasna', 'register-pool');
    assert.equal(receipt.contractAddress, null);
    assert.equal(getAddress(receipt.to!), getAddress(coordinator.address));
    assert.equal(
      getAddress(await coordinator.read.registers([poolId])),
      getAddress(register.address),
    );
    const after = await f.nonce();
    await f.run(legacyRelease, 'register-pool');
    assert.deepEqual(await f.nonce(), after);
  },
);

void test(
  'pooled testnet creates a fresh release one transaction at a time and reconciles interrupted journals',
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture(t);
    const release = 'pooled-testnet-002';
    const reserve = '10000000000000000';
    setInputs(t, {
      MAKER: '',
      LASNA_RESERVE_WEI: reserve,
      BASE_RESERVE_WEI: reserve,
      UNICHAIN_RESERVE_WEI: reserve,
    });
    const unchanged = await f.nonce();
    await assert.rejects(
      f.run(release, 'base-merchant-vault', false),
      /connected wallet/i,
    );
    await assert.rejects(f.run(release, 'export-manifest'), /read-only/i);
    await assert.rejects(
      f.run(release, 'coordinator', false, {
        readClient: () => f.readClient('baseSepolia'),
      }),
      /chain/i,
    );
    await assert.rejects(
      f.run(release, 'coordinator', true, {
        connect: async () => f.services.connect('baseSepolia'),
      }),
      /chain/i,
    );
    await assert.rejects(
      f.run(release, 'coordinator', true, {
        connect: async () => {
          const chain = await f.services.connect('lasna');
          const request = chain.provider.request.bind(chain.provider);
          const wrongSignerProvider = new Proxy(chain.provider, {
            get(target, field, receiver) {
              if (field === 'request')
                return (args: Parameters<typeof request>[0]) =>
                  args.method === 'eth_accounts'
                    ? Promise.resolve([f.maker])
                    : request(args);
              return Reflect.get(target, field, receiver);
            },
          });
          return new Proxy(chain, {
            get(target, field) {
              return field === 'provider'
                ? wrongSignerProvider
                : Reflect.get(target, field);
            },
          });
        },
      }),
      /signer|Operator|account/i,
    );
    assert.deepEqual(await f.nonce(), unchanged);

    let reviews = 0;
    const decline = async () => {
      reviews++;
      return false;
    };
    assert.equal(
      await f.run(release, 'coordinator', true, {}, decline),
      undefined,
    );
    assert.equal(reviews, 1);
    assert.deepEqual(await f.nonce(), unchanged);

    const coordinator = await f.broadcast(release, 'lasna', 'coordinator');
    assert(coordinator.contractAddress);
    const coordinatorAddress = getAddress(coordinator.contractAddress);
    const tx = await f
      .readClient('lasna')
      .getTransaction({ hash: coordinator.transactionHash });
    assert.equal(tx.maxPriorityFeePerGas, 1n);
    const journal = f.journal(release, 'lasna', 'coordinator');
    const original = await readFile(journal, 'utf8');
    const lines = original.trimEnd().split('\n');
    const sent = lines.findIndex(
      (line) => line !== '' && JSON.parse(line).type === 'TRANSACTION_SEND',
    );
    assert(sent > 0);

    const created = await f.nonce();
    // The RPC submission can succeed even when its response is lost. Ignition
    // wrote the send intent but did not record a transaction hash in this copy.
    await writeFile(journal, lines.slice(0, sent).join('\n') + '\n');
    await assert.rejects(f.run(release, 'coordinator'), /reconcil|uncertain/i);
    assert.deepEqual(await f.nonce(), created);

    // Recover from a process stopping after recording the hash and before it
    // recorded confirmation. The chain receipt already exists.
    await writeFile(journal, lines.slice(0, sent + 1).join('\n') + '\n');
    await f.run(release, 'coordinator');
    assert.deepEqual(await f.nonce(), created);

    await f.broadcast(release, 'lasna', 'share-register');
    await f.broadcast(release, 'lasna', 'register-pool');
    await f.broadcast(release, 'lasna', 'configure-share-limits');
    const routers = new Map<NetworkName, Address>();
    for (const name of ['baseSepolia', 'unichainSepolia'] as const) {
      const prefix = prefixes[name];
      const step = `${prefix}-router`;
      const before = await f.nonce();
      await f.run(release, step, false);
      assert.deepEqual(await f.nonce(), before);
      assert.equal(f.l1Quotes.at(-1), name);
      const router = (await f.broadcast(release, name, step)).contractAddress;
      assert(router);
      routers.set(name, getAddress(router));
      assert(
        (await f.broadcast(release, name, `${prefix}-pool-vault`))
          .contractAddress,
      );
      const corrective = (
        await f.broadcast(release, name, `${prefix}-corrective-vault`)
      ).contractAddress;
      assert(corrective);
      const vault = await f.chain(name).viem.getContractAt('Vault', corrective);
      assert.equal(getAddress(await vault.read.owner()), f.operator);
      await f.broadcast(release, 'lasna', `register-${prefix}-route`);
      for (const suffix of [
        'admit-pool',
        'admit-corrective',
        'set-corrective-target',
      ])
        await f.broadcast(release, name, `${prefix}-${suffix}`);
    }
    assert.equal(routers.get('baseSepolia'), routers.get('unichainSepolia'));
    const base = await f.transaction(release, 'baseSepolia', 'base-router');
    const uni = await f.transaction(
      release,
      'unichainSepolia',
      'unichain-router',
    );
    assert.notEqual(base.transactionHash, uni.transactionHash);

    const beforeFunding = await f.nonce();
    await assert.rejects(
      f.run(release, 'bind-base-pool-vault'),
      /fund|reserve/i,
    );
    assert.deepEqual(await f.nonce(), beforeFunding);
    await f.broadcast(release, 'lasna', 'fund-coordinator-reserve');
    await f.broadcast(release, 'baseSepolia', 'base-fund-router-reserve');
    await f.broadcast(
      release,
      'unichainSepolia',
      'unichain-fund-router-reserve',
    );

    const funded = await f.nonce();
    process.env.BASE_RESERVE_WEI = String(BigInt(reserve) + 1n);
    await assert.rejects(
      f.run(release, 'base-fund-router-reserve'),
      /input|reconcil/i,
    );
    assert.deepEqual(await f.nonce(), funded);
    delete process.env.BASE_RESERVE_WEI;
    await f.run(release, 'base-fund-router-reserve', true, {}, decline);
    assert.equal(reviews, 1);
    assert.deepEqual(await f.nonce(), funded);

    await verifyInitialSnapshots(f, release, coordinatorAddress);
    const beforeExport = await f.nonce();
    await f.run(release, 'export-manifest', false);
    assert.deepEqual(await f.nonce(), beforeExport);
    const manifest = parsePooledDeployment(
      await readFile(join(f.reportsRoot, release, 'deployment.json'), 'utf8'),
    );
    assert.equal(manifest.release, release);
    assert.equal(manifest.coordinator.address, coordinatorAddress);
    assert.equal(
      manifest.coordinator.startBlock,
      String(coordinator.blockNumber),
    );
    assert.deepEqual(manifest.merchants, []);
    assert.deepEqual(manifest.providers, []);
    assert.deepEqual(
      manifest.routes.map(({ chainId, router, startBlock, merchantVaults }) => [
        chainId,
        router,
        startBlock,
        merchantVaults,
      ]),
      [
        [
          testnetNetworks.baseSepolia.chainId,
          routers.get('baseSepolia'),
          String(base.blockNumber),
          [],
        ],
        [
          testnetNetworks.unichainSepolia.chainId,
          routers.get('unichainSepolia'),
          String(uni.blockNumber),
          [],
        ],
      ],
    );
  },
);
