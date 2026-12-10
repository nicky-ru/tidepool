import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { NetworkConnection } from 'hardhat/types/network';
import { toHex, keccak256, stringToHex, type Address, type Hex } from 'viem';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

const system = '0x8888888888888888888888888888888888888888';

export async function deployPooledLocal({
  coordinatorChain,
  paymentChains,
}: {
  coordinatorChain: NetworkConnection;
  paymentChains: NetworkConnection[];
}) {
  const coordinatorId = profile.networks.find(
    (n) => n.role === 'coordinator',
  )!.chainId;
  const chains = [coordinatorChain, ...paymentChains];
  const ids = await Promise.all(
    chains.map(async (c) => (await c.viem.getPublicClient()).getChainId()),
  );
  assert.deepEqual(
    ids,
    [coordinatorId, ...profile.pool.chainIds],
    'Wrong local deployment networks or order',
  );
  const clients = await coordinatorChain.viem.getWalletClients();
  const owners = clients.slice(0, 6).map((w) => w.account.address);
  assert.equal(
    new Set(owners).size,
    6,
    'Expected six distinct unlocked local wallets',
  );
  const operator = owners[0]!;
  for (const c of paymentChains) {
    const accounts = await c.viem.getWalletClients();
    assert.deepEqual(
      accounts.slice(0, 6).map((w) => w.account.address),
      owners,
    );
  }

  const deploymentId = toHex(randomBytes(32));
  const id = (label: string) =>
    keccak256(stringToHex(deploymentId + '/' + label));
  const poolId = id('base-unichain');
  const merchants = owners.slice(1, 3).map((owner) => ({
    owner,
    merchantId: id('merchant/' + owner),
    participantId: id('participant/' + owner),
  }));
  const providers = [owners[4]!, owners[5]!, merchants[0]!.owner];
  const correctiveParticipant = {
    owner: providers[0]!,
    participantId: id('participant/' + providers[0]!),
  };
  const journal: {
    chainId: number;
    action: string;
    transactionHash: Hex;
    blockNumber: string;
  }[] = [];
  async function confirm(
    c: NetworkConnection,
    chainId: number,
    action: string,
    hash: Hex,
  ) {
    const receipt = await (
      await c.viem.getPublicClient()
    ).waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', action);
    journal.push({
      chainId,
      action,
      transactionHash: hash,
      blockNumber: String(receipt.blockNumber),
    });
  }

  const cc = await coordinatorChain.viem.getPublicClient();
  const startBlock = await cc.getBlockNumber({ cacheTime: 0 });
  const recorder =
    await coordinatorChain.viem.deployContract('CoordinatorSystem');
  const code = await cc.getCode({ address: recorder.address });
  assert(code && code !== '0x');
  const previous = await cc.getCode({ address: system });
  if (previous && previous !== '0x')
    assert.equal(previous, code, 'Unexpected local system bytecode');
  else {
    const local = await coordinatorChain.viem.getTestClient({
      mode: 'hardhat',
    });
    await local.setCode({ address: system, bytecode: code });
  }
  const localSystem = await coordinatorChain.viem.getContractAt(
    'CoordinatorSystem',
    system,
  );
  await confirm(
    coordinatorChain,
    coordinatorId,
    'use-system-request-events',
    await localSystem.write.setEventOnly([true]),
  );
  const deployedCoordinator = await coordinatorChain.viem.deployContract(
    'PooledCoordinator',
    [deploymentId, operator],
    { client: { wallet: clients[3]! } },
  );
  const coordinator = await coordinatorChain.viem.getContractAt(
    'PooledCoordinator',
    deployedCoordinator.address,
    { client: { wallet: clients[0]! } },
  );
  const [base, uni] = profile.pool.chainIds;
  assert(base && uni);
  const register = await coordinatorChain.viem.deployContract(
    'PoolShareRegister',
    [coordinator.address, poolId, [BigInt(base), BigInt(uni)]],
  );
  const registered = (action: string, hash: Hex) =>
    confirm(coordinatorChain, coordinatorId, action, hash);
  await registered(
    'registerPool',
    await coordinator.write.registerPool([poolId, register.address]),
  );
  const automator = await coordinatorChain.viem.deployContract(
    'SweepAutomator',
    [coordinator.address, poolId],
  );
  await registered(
    'setAutomator',
    await coordinator.write.setAutomator([automator.address]),
  );
  await registered(
    'configureLimits',
    await register.write.configureLimits([
      [1000000000n, 1000000000n],
      [100000000n, 100000000n],
      1000000000n,
    ]),
  );
  const routes = [];
  for (const c of paymentChains) {
    const client = await c.viem.getPublicClient();
    const chainId = await client.getChainId();
    const start = await client.getBlockNumber({ cacheTime: 0 });
    const token = await c.viem.deployContract('AuthorizationToken');
    assert.equal(await token.read.decimals(), profile.pool.decimals);
    const proxy = await c.viem.deployContract('RouterTestProxy');
    const router = await c.viem.deployContract('PooledRouter', [
      deploymentId,
      BigInt(coordinatorId),
      coordinator.address,
      token.address,
      proxy.address,
      operator,
    ]);
    const vault = await c.viem.deployContract('PoolVault', [
      router.address,
      poolId,
    ]);
    const local = (action: string, hash: Hex) =>
      confirm(c, chainId, action, hash);
    await local(
      'admitPool',
      await router.write.admitPool([poolId, vault.address, 1000000n]),
    );
    await registered(
      'registerRoute',
      await coordinator.write.registerRoute([
        BigInt(chainId),
        router.address,
        token.address,
      ]),
    );
    await registered(
      'bindPoolVault',
      await coordinator.write.bindPoolVault([
        poolId,
        BigInt(chainId),
        vault.address,
      ]),
    );
    await registered(
      'registerRouteSubscription',
      await automator.write.registerRouteSubscription([BigInt(chainId)]),
    );
    await registered(
      'setDestinationFloor',
      await automator.write.setDestinationFloor([BigInt(chainId), 1000000n]),
    );
    const merchantVaults: { merchantId: Hex; vault: Address }[] = [];
    for (const { owner, merchantId, participantId } of merchants) {
      const merchantVault = await c.viem.deployContract('Vault', [
        owner,
        router.address,
        token.address,
      ]);
      await local(
        'admitMerchant',
        await router.write.admitMerchant([
          merchantId,
          participantId,
          merchantVault.address,
        ]),
      );
      await registered(
        'bindMerchant',
        await coordinator.write.bindMerchant([
          merchantId,
          participantId,
          owner,
          BigInt(chainId),
          merchantVault.address,
        ]),
      );
      await registered(
        'registerSeededMerchant',
        await automator.write.registerSeededMerchant([
          merchantId,
          owner,
          BigInt(chainId),
          merchantVault.address,
        ]),
      );
      merchantVaults.push({ merchantId, vault: merchantVault.address });
    }
    const correctiveVault = await c.viem.deployContract('Vault', [
      correctiveParticipant.owner,
      router.address,
      token.address,
    ]);
    await local(
      'admitCorrective',
      await router.write.admitCorrective([
        correctiveParticipant.participantId,
        correctiveVault.address,
      ]),
    );
    await local(
      'setCorrectiveTarget',
      await router.write.setCorrectiveTarget([poolId, 100_000_000n]),
    );
    await registered(
      'bindCorrective',
      await coordinator.write.bindCorrective([
        correctiveParticipant.participantId,
        correctiveParticipant.owner,
        BigInt(chainId),
        correctiveVault.address,
      ]),
    );
    routes.push({
      chainId,
      startBlock: String(start),
      token: token.address,
      decimals: profile.pool.decimals,
      router: router.address,
      callbackProxy: proxy.address,
      poolVault: vault.address,
      merchantVaults,
      correctiveVault: correctiveVault.address,
    });
  }
  return {
    protocolVersion: profile.protocolVersion,
    release: profile.release,
    deploymentId,
    operator,
    coordinator: {
      chainId: coordinatorId,
      address: coordinator.address,
      automator: automator.address,
      mandates: await coordinator.read.mandates(),
      system,
      startBlock: String(startBlock),
    },
    pool: { poolId, shareRegister: register.address },
    merchants,
    providers,
    correctiveParticipant,
    routes,
    journal,
  };
}
