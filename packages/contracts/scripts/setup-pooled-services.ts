import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { network } from 'hardhat';
import { MultiProcessMutex } from '@nomicfoundation/hardhat-utils/synchronization';
import type { NetworkConnection } from 'hardhat/types/network';
import { isAddressEqual, parseEther, type Hex } from 'viem';
import {
  generatePrivateKey,
  mnemonicToAccount,
  privateKeyToAccount,
} from 'viem/accounts';
import {
  merchantEndpointMessage,
  parsePooledDeployment,
  pooledMerchantVault,
  type MerchantEndpoint,
} from '@reactive402/shared/pooled';
import { createLocalRelay } from './pooled-relay.js';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

// Initialize only freshly deployed local EVMs. The session record is created
// before value moves so an interrupted initial setup can resume.
const manifestPath = await realpath(process.env.POOLED_DEPLOYMENT ?? '');
const dir = dirname(manifestPath);
const deployment = parsePooledDeployment(await readFile(manifestPath, 'utf8'));
assert.equal(deployment.release, 'local-v02-001', 'Select a local deployment');
const directory = join(dir, 'services');
await mkdir(directory, { recursive: true, mode: 0o700 });
const envPath = (role: string) => join(directory, role + '.env');
async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
async function writePrivate(path: string, data: string) {
  const tmp = path + '.tmp';
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
}
async function writeEnv(role: string, env: Record<string, string>) {
  // Quoted dotenv values support paths containing whitespace; reject embedded delimiters.
  const lines = Object.entries(env).map(([key, value]) => {
    if (/['\r\n]/.test(value)) throw Error('Unsupported local path in ' + key);
    return key + "='" + value + "'";
  });
  await writePrivate(envPath(role), lines.join('\n') + '\n');
}
const lock = new MultiProcessMutex(join(dir, 'relay.lock'), 1000);
await lock.use(async () => {
  if (
    (await readOptional(join(directory, 'ready'))) === deployment.deploymentId
  ) {
    console.log('Service configuration ready in', directory);
    return;
  }
  const connections = new Map<number, NetworkConnection>();
  try {
    for (const n of profile.networks)
      connections.set(n.chainId, await network.create(n.name + 'Rpc'));
    const cc = connections.get(deployment.coordinator.chainId)!;
    const coord = await cc.viem.getContractAt(
      'PooledCoordinator',
      deployment.coordinator.address,
    );
    const register = await cc.viem.getContractAt(
      'PoolShareRegister',
      deployment.pool.shareRegister,
    );
    const mandate = await cc.viem.getContractAt(
      'TreasuryMandates',
      deployment.coordinator.mandates,
    );
    assert.equal(await coord.read.deploymentId(), deployment.deploymentId);
    const accounts = await cc.viem.getWalletClients();
    const operator = mnemonicToAccount(
      'test test test test test test test test test test test junk',
    );
    assert(
      isAddressEqual(operator.address, deployment.operator),
      'Requires the disposable default local operator',
    );
    const stateFile = join(directory, 'setup.json');
    const stored = await readOptional(stateFile);
    type Setup = {
      deploymentId: Hex;
      sponsor: Hex;
      buyer: Hex;
      issuedAt: string;
      apiKeys: Record<string, string>;
      permissionlessKey?: string;
    };
    async function initialize(): Promise<Setup> {
      assert.equal(
        await register.read.epoch(),
        0n,
        'Select a fresh local deployment',
      );
      for (const m of deployment.merchants)
        assert.equal(
          await mandate.read.revision([m.merchantId]),
          0n,
          'Existing merchant policy',
        );
      for (const r of deployment.routes) {
        const chain = connections.get(r.chainId)!;
        const v = await chain.viem.getContractAt('PoolVault', r.poolVault);
        assert.equal(await v.read.depositNonce(), 0n, 'Existing liquidity');
      }
      const now = (await (await cc.viem.getPublicClient()).getBlock())
        .timestamp;
      const state: Setup = {
        deploymentId: deployment.deploymentId,
        sponsor: generatePrivateKey(),
        buyer: generatePrivateKey(),
        issuedAt: now.toString(),
        permissionlessKey: randomBytes(32).toString('hex'),
        apiKeys: Object.fromEntries(
          deployment.merchants.map((m) => [
            m.merchantId,
            randomBytes(32).toString('hex'),
          ]),
        ),
      };
      await writePrivate(stateFile, JSON.stringify(state));
      return state;
    }
    const state: Setup = stored ? JSON.parse(stored) : await initialize();
    assert.equal(state.deploymentId, deployment.deploymentId);
    const buyer = privateKeyToAccount(state.buyer),
      sponsor = privateKeyToAccount(state.sponsor);
    const relay = await createLocalRelay(
      deployment,
      connections,
      join(dir, 'relay.sqlite'),
    );
    try {
      async function drain() {
        for (let i = 0; i < 100; i++) {
          const r = await relay.tick();
          assert.equal(r.blocked, 0, 'A local callback is blocked');
          if (!r.delivered) return;
        }
        throw Error('Local delivery did not settle');
      }
      for (const [index, r] of deployment.routes.entries()) {
        const chain = connections.get(r.chainId)!,
          pc = await chain.viem.getPublicClient();
        const wallet = (await chain.viem.getWalletClients())[0]!;
        const maker = (await chain.viem.getWalletClients())[4]!;
        const token = await chain.viem.getContractAt(
          'AuthorizationToken',
          r.token,
        );
        const pool = await chain.viem.getContractAt('PoolVault', r.poolVault);
        const router = await chain.viem.getContractAt('PooledRouter', r.router);
        if ((await router.read.fundingStatus())[1] < parseEther('0.01'))
          await router.write.fundReserve({ value: parseEther('0.01') });
        if (
          (await pc.getBalance({ address: sponsor.address })) <
          parseEther('0.01')
        )
          await wallet.sendTransaction({
            to: sponsor.address,
            value: parseEther('0.1'),
          });
        const seed = async (to: typeof buyer.address, amount: bigint) => {
          const held = await token.read.balanceOf([to]);
          if (held < amount) await token.write.mint([to, amount - held]);
        };
        await seed(buyer.address, 1_000_000n);
        // Seed separate wallet funds for the local product's two deposit journeys.
        if (index === 0) {
          await seed(deployment.providers[1]!, 20_000_000n);
          await seed(deployment.merchants[0]!.owner, 20_000_000n);
        }
        if ((await pool.read.depositNonce()) === 0n) {
          await seed(maker.account.address, 100_000_000n);
          await token.write.approve([r.poolVault, 100_000_000n], {
            account: maker.account,
          });
          await pool.write.queueDeposit([100_000_000n, 1n], {
            account: maker.account,
          });
        }
        // First real purchase crosses the strict merchant's 50 USDC threshold.
        await seed(
          pooledMerchantVault(r, deployment.merchants[index]!.merchantId),
          49_990_000n,
        );
      }
      if ((await coord.read.fundingStatus())[1] < parseEther('0.01'))
        await coord.write.fundReserve({ value: parseEther('0.01') });
      if (deployment.coordinator.automator) {
        const automator = await cc.viem.getContractAt(
          'SweepAutomator',
          deployment.coordinator.automator,
        );
        if ((await automator.read.fundingStatus())[1] < parseEther('0.01'))
          await automator.write.fundReserve({ value: parseEther('0.01') });
      }
      await drain();
      if ((await register.read.epoch()) === 0n)
        await register.write.closeEpoch();
      await drain();
      if ((await register.read.phase()) === 1)
        await register.write.priceEpoch();
      await drain();
      assert.equal(await register.read.supply(), 200_000_000n);
      const expiresAt = BigInt(state.issuedAt) + 86_400n;
      for (const [i, m] of deployment.merchants.entries()) {
        const owner = accounts.find((w) =>
          isAddressEqual(w.account.address, m.owner),
        )!;
        const sources = i === 0 ? [deployment.routes[0]!] : deployment.routes;
        const rules = sources.map((src) => {
          const dst = deployment.routes.find((r) => r.chainId !== src.chainId)!;
          return {
            poolId: deployment.pool.poolId,
            sourceChainId: BigInt(src.chainId),
            sourceVault: pooledMerchantVault(src, m.merchantId),
            destinationChainId: BigInt(dst.chainId),
            destinationRecipient: m.owner,
            operatorRecipient: deployment.operator,
            accumulationThreshold: 50_000_000n,
            operatingFloor: 0n,
            grossLot: 50_000_000n,
            minimumNet: 49_500_000n,
            maximumFee: 500_000n,
            expiresAt,
          };
        });
        if ((await mandate.read.revision([m.merchantId])) === 0n)
          await mandate.write.setPolicy([m.merchantId, 0n, rules], {
            account: owner.account,
          });
        assert.equal(await mandate.read.revision([m.merchantId]), 1n);
        const doc: MerchantEndpoint = {
          deploymentId: deployment.deploymentId,
          merchantId: m.merchantId,
          endpointId: 'report',
          revision: '1',
          issuedAt: state.issuedAt,
          expiresAt: String(expiresAt),
          acceptedChainIds: deployment.routes.map((r) => r.chainId),
          treasury: {
            policyRevision: '1',
            destinationsInPreferenceOrder: i === 0 ? [31338] : [31337, 31338],
            allowRetainLocally: i !== 0,
          },
        };
        const signature = await owner.signMessage({
          message: merchantEndpointMessage(doc),
        });
        await writePrivate(
          join(directory, m.merchantId + '.json'),
          JSON.stringify({ document: doc, signature }, null, 2) + '\n',
        );
      }
      const common = {
        POOLED_DEPLOYMENT: manifestPath,
        POOLED_ENDPOINT_DIRECTORY: directory,
        POOLED_FACILITATOR_KEYS: JSON.stringify(state.apiKeys),
      };
      const db = join(directory, 'facilitator.sqlite');
      const permissionlessKey =
        state.permissionlessKey ?? randomBytes(32).toString('hex');
      await writeEnv('facilitator', {
        ...common,
        POOLED_PERMISSIONLESS_FACILITATOR_KEY: permissionlessKey,
        COORDINATION_DB: db,
        ...Object.fromEntries(
          deployment.routes.map((r) => [
            'SPONSOR_PRIVATE_KEY_' + r.chainId,
            state.sponsor,
          ]),
        ),
      });
      await writeEnv('merchant', {
        ...common,
        POOLED_PERMISSIONLESS_FACILITATOR_KEY: permissionlessKey,
        RESOURCE_DB: join(directory, 'payments.sqlite'),
      });
      const m = deployment.merchants[0]!;
      await writeEnv('buyer', {
        POOLED_DEPLOYMENT: manifestPath,
        POOLED_ENDPOINT_DIRECTORY: directory,
        BUYER_PRIVATE_KEY: state.buyer,
        PAYMENT_CHAIN_ID: '31337',
        RESOURCE_URL:
          'http://127.0.0.1:3001/merchants/' + m.merchantId + '/report',
      });
      // Keep local block timestamps advancing when no one submits transactions.
      for (const c of connections.values()) {
        const testClient = await c.viem.getTestClient({ mode: 'hardhat' });
        await testClient.setIntervalMining({ interval: 10 });
      }
      await writePrivate(join(directory, 'ready'), deployment.deploymentId);
      console.log('Service configuration ready in', directory);
    } finally {
      await relay.close();
    }
  } finally {
    await Promise.all([...connections.values()].map((c) => c.close()));
  }
});
