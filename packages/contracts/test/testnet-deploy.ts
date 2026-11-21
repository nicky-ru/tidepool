import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { config, network } from 'hardhat';
import { createHardhatRuntimeEnvironment } from 'hardhat/hre';
import ignitionViem from '@nomicfoundation/hardhat-ignition-viem';
import { concatHex, getAddress, isHex } from 'viem';
import networkReference from '../../../docs/network-reference.json' with { type: 'json' };
import { deployTestnet } from '../scripts/testnet-deploy.js';

const system = '0x8888888888888888888888888888888888888888';
const chainIds = [5318007, 84532, 11155111, 1301] as const;
const names = ['lasna', 'baseSepolia', 'ethereumSepolia', 'unichainSepolia'];

async function startChain(t: TestContext, chainId: number) {
  const backend = await network.create({
    network: 'hardhatMainnet',
    override: { chainId },
  });
  t.after(() => backend.close());
  const client = await backend.viem.getPublicClient();
  const testClient = await backend.viem.getTestClient();
  const route = networkReference.chains.find(
    (item) => item.chainId === chainId,
  );
  if (route) {
    // Runtime returns the ABI-encoded precision of canonical USDC.
    await testClient.setCode({
      address: getAddress(route.token),
      bytecode: '0x600660005260206000f3',
    });
    await testClient.setCode({
      address: getAddress(route.callbackProxy),
      bytecode: '0x00',
    });
  } else {
    await testClient.setCode({ address: system, bytecode: '0x00' });
  }

  const state = { interruptDeployment: false, gasEstimates: 0 };
  const server = createServer((req, res) => {
    void (async () => {
      const request = (await json(req)) as {
        id: string | number;
        method: string;
        params?: unknown[];
      };
      const envelope = { jsonrpc: '2.0', id: request.id };
      res.setHeader('Content-Type', 'application/json');
      try {
        if (
          state.interruptDeployment &&
          request.method === 'eth_estimateGas' &&
          ++state.gasEstimates > 1
        ) {
          res.end(
            JSON.stringify({
              ...envelope,
              error: {
                code: -32000,
                message: 'Test RPC paused before broadcast',
              },
            }),
          );
          return;
        }
        const result = await backend.provider.request({
          method: request.method,
          params: request.params ?? [],
        });
        res.end(JSON.stringify({ ...envelope, result }));
      } catch (error) {
        res.end(
          JSON.stringify({
            ...envelope,
            error: { code: -32000, message: String(error) },
          }),
        );
      }
    })().catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    backend,
    client,
    chainId,
    state,
    url: `http://127.0.0.1:${address.port}`,
  };
}

void test(
  'Ignition deploys a versioned four-chain testnet release and resumes a partial run',
  { timeout: 45_000 },
  async (t) => {
    const [lasna, base, ethereum, unichain] = await Promise.all(
      chainIds.map((id) => startChain(t, id)),
    );
    assert(lasna && base && ethereum && unichain);
    const chains = [lasna, base, ethereum, unichain];
    const [operator, merchant, maker, wrongSigner] =
      await lasna.backend.viem.getWalletClients();
    assert(operator && merchant && maker && wrongSigner);
    const roles = {
      operator: getAddress(operator.account.address),
      merchant: getAddress(merchant.account.address),
      maker: getAddress(maker.account.address),
    };
    // Distinct creation nonces ensure a router's own address cannot pass the
    // assertion that it points to the Lasna coordinator.
    await Promise.all(
      chains.map(async ({ backend }, index) => {
        const testClient = await backend.viem.getTestClient();
        await testClient.setNonce({ address: roles.operator, nonce: index });
      }),
    );
    const directory = await mkdtemp(join(tmpdir(), 'reactive402-ignition-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const lasnaIgnition = config.networks.lasna?.ignition;
    assert.equal(lasnaIgnition?.maxPriorityFeePerGas, 1n);
    const networks = Object.fromEntries(
      chains.map(({ url, chainId }, index) => [
        names[index],
        {
          type: 'http' as const,
          url,
          chainId,
          accounts: 'remote' as const,
          ...(chainId === lasna.chainId && { ignition: lasnaIgnition }),
        },
      ]),
    );
    const createHre = (networkConfig = networks) =>
      createHardhatRuntimeEnvironment(
        {
          plugins: [ignitionViem],
          ignition: {
            requiredConfirmations: 1,
            maxRetries: 1,
            retryInterval: 20,
          },
          paths: { ignition: directory, artifacts: config.paths.artifacts },
          networks: networkConfig,
        },
        {},
        config.paths.root,
      );
    const hre = await createHre();
    const nonce = () =>
      Promise.all(
        chains.map(
          async ({ client }, index) =>
            (await client.getTransactionCount({ address: roles.operator })) -
            index,
        ),
      );
    const run = { release: 'local-first', roles, broadcast: true };
    const manifestFile = join(
      directory,
      'deployments',
      run.release,
      'contracts.json',
    );

    assert.equal(
      await deployTestnet(hre, { ...run, broadcast: false }),
      undefined,
    );
    assert.deepEqual(await nonce(), [0, 0, 0, 0]);
    await assert.rejects(readFile(manifestFile), { code: 'ENOENT' });

    const wrongChain = await createHre({
      ...networks,
      ethereumSepolia: {
        type: 'http',
        url: base.url,
        chainId: ethereum.chainId,
        accounts: 'remote',
      },
    });
    await assert.rejects(
      deployTestnet(wrongChain, { ...run, release: 'wrong-chain' }),
      /chain/i,
    );
    // A valid-looking address outside the RPC account list must never sign.
    await assert.rejects(
      deployTestnet(hre, {
        ...run,
        release: 'wrong-signer',
        roles: {
          ...roles,
          operator: '0x0000000000000000000000000000000000000001',
        },
      }),
      /signer|operator/i,
    );
    assert.deepEqual(await nonce(), [0, 0, 0, 0]);

    unichain.state.interruptDeployment = true;
    await assert.rejects(deployTestnet(hre, run));
    const partialNonces = await nonce();
    assert.equal(partialNonces[0], 1, 'coordinator is mined before routers');
    assert.equal(partialNonces[3], 0, 'interrupted chain is still pending');
    await assert.rejects(readFile(manifestFile), { code: 'ENOENT' });
    unichain.state.interruptDeployment = false;

    const manifest = await deployTestnet(hre, run);
    assert(manifest);
    assert.deepEqual(
      JSON.parse(await readFile(manifestFile, 'utf8')),
      manifest,
    );
    assert.equal(manifest.coordinatorChainId, lasna.chainId);
    assert.equal(manifest.chains.length, 3);
    const coordinator = await lasna.backend.viem.getContractAt(
      'Coordinator',
      manifest.coordinator,
    );
    assert.deepEqual(await coordinator.read.participants(), [
      roles.merchant,
      roles.maker,
      roles.operator,
    ]);
    assert.equal((await coordinator.read.configuration())[1], true);
    const coordinatorReceipt = await lasna.client.getTransactionReceipt({
      hash: manifest.coordinatorTransactionHash,
    });
    const coordinatorTransaction = await lasna.client.getTransaction({
      hash: manifest.coordinatorTransactionHash,
    });
    assert.equal(coordinatorTransaction.maxPriorityFeePerGas, 1n);
    assert.equal(coordinatorReceipt.status, 'success');
    assert.equal(
      String(coordinatorReceipt.blockNumber),
      manifest.coordinatorStartBlock,
    );
    for (const route of manifest.chains) {
      const chain = chains.find(({ chainId }) => chainId === route.chainId);
      assert(chain);
      const router = await chain.backend.viem.getContractAt(
        'Router',
        route.router,
      );
      const receipt = await chain.client.getTransactionReceipt({
        hash: route.transactionHash,
      });
      assert.equal(receipt.status, 'success');
      assert.equal(String(receipt.blockNumber), route.startBlock);
      assert.equal(
        receipt.contractAddress?.toLowerCase(),
        route.router.toLowerCase(),
      );
      assert.equal(await router.read._CALLBACK_SENDER(), manifest.coordinator);
      assert.equal(
        await router.read.coordinatorChainId(),
        BigInt(lasna.chainId),
      );
      assert.equal(
        await router.read._SERVICE_PROVIDER(),
        getAddress(route.callbackProxy),
      );
      assert.equal(await router.read.token(), getAddress(route.token));
    }
    assert.deepEqual(await nonce(), [1, 1, 1, 1]);
    assert.deepEqual(await deployTestnet(hre, run), manifest);
    assert.deepEqual(await nonce(), [1, 1, 1, 1]);

    const changedArtifactHre = await createHre();
    const readArtifact = changedArtifactHre.artifacts.readArtifact.bind(
      changedArtifactHre.artifacts,
    );
    t.mock.method(
      changedArtifactHre.artifacts,
      'readArtifact',
      async (name: string) => {
        const artifact = await readArtifact(name);
        assert(isHex(artifact.bytecode));
        return {
          ...artifact,
          bytecode: concatHex([artifact.bytecode, '0x00']),
        };
      },
    );
    await assert.rejects(
      deployTestnet(changedArtifactHre, run),
      /release|bytecode/i,
    );
    await assert.rejects(
      deployTestnet(hre, {
        ...run,
        roles: { ...roles, maker: wrongSigner.account.address },
      }),
      /release|inputs/i,
    );
    assert.deepEqual(await nonce(), [1, 1, 1, 1]);

    const next = await deployTestnet(hre, { ...run, release: 'local-second' });
    assert(next);
    assert.notEqual(next.coordinator, manifest.coordinator);
    for (const route of next.chains) {
      assert.notEqual(
        route.router,
        manifest.chains.find(({ chainId }) => chainId === route.chainId)
          ?.router,
      );
    }
    assert.deepEqual(await nonce(), [2, 2, 2, 2]);
  },
);
