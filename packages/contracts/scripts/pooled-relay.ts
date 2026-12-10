// Models Omni transport on the three local Hardhat networks only.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { NetworkConnection } from 'hardhat/types/network';
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeEventLog,
  getAddress,
  getAbiItem,
  isAddressEqual,
  parseEther,
  toEventSelector,
  toFunctionSelector,
  zeroHash,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { abis } from '@reactive402/shared';
import { pooledAbis, type PooledDeployment } from '@reactive402/shared/pooled';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

const request = getAbiItem({ abi: abis.CoordinatorSystem, name: 'Request' });
const evidence = getAbiItem({ abi: pooledAbis.PooledRouter, name: 'Evidence' });
const merchantVaultCreated = getAbiItem({
  abi: pooledAbis.PooledRouter,
  name: 'MerchantVaultCreated',
});
const continuationSelector = toFunctionSelector(
  'continueSweep(address,uint256)',
);
const transfer = getAbiItem({ abi: abis.AuthorizationToken, name: 'Transfer' });

type Result = { status: 'delivered' | 'blocked'; hash?: Hex; reason?: string };
type Sink = (log: Log<bigint, number, false>) => Promise<Result | undefined>;

export async function createLocalRelay(
  manifest: PooledDeployment,
  connections: Map<number, NetworkConnection>,
  dbFile: string,
) {
  assert.equal(manifest.protocolVersion, profile.protocolVersion);
  assert.equal(manifest.release, profile.release);
  const coord = manifest.coordinator;
  assert.equal(
    coord.chainId,
    profile.networks.find((n) => n.role === 'coordinator')!.chainId,
  );
  assert.deepEqual(
    manifest.routes.map((r) => r.chainId),
    profile.pool.chainIds,
  );
  const connection = (chainId: number) => {
    const c = connections.get(chainId);
    assert(
      c &&
        profile.networks.some(
          (n) =>
            n.chainId === chainId &&
            (n.name === c.networkName || n.name + 'Rpc' === c.networkName),
        ),
    );
    return c;
  };
  const cc = connection(coord.chainId);
  const coordinator = await cc.viem.getContractAt(
    'PooledCoordinator',
    coord.address,
  );
  const cclient = await cc.viem.getPublicClient();
  assert.equal(await cclient.getChainId(), coord.chainId);
  assert.equal(await coordinator.read.deploymentId(), manifest.deploymentId);
  assert(
    isAddressEqual(
      await coordinator.read._SERVICE_PROVIDER(),
      coord.system as Address,
    ),
  );
  const system = await cc.viem.getContractAt(
    'CoordinatorSystem',
    coord.system as Address,
  );
  const automator = coord.automator
    ? await cc.viem.getContractAt('SweepAutomator', coord.automator)
    : undefined;
  // A dedicated local relay wallet keeps its nonce stream separate from the policy operator.
  const relayWallet = (await cc.viem.getWalletClients())[7]!;
  const inputs: {
    id: number;
    start: bigint;
    addresses: Address[];
    sink: Sink;
  }[] = [];
  const deliverers = new Map<
    number,
    (payload: Hex, gas: bigint) => Promise<Result>
  >();
  const cleanup: (() => Promise<void>)[] = [];
  // Both local proxies expose deliver(target, payload) and inject the caller
  // as the callback identity. Each allowed path is fixed by the manifest.
  async function registerDelivery(
    chainId: number,
    requester: Address,
    recipient: Address,
    proxyAddress: Address,
  ) {
    const c = connection(chainId);
    const client = await c.viem.getPublicClient();
    const proxy = await c.viem.getContractAt('RouterTestProxy', proxyAddress);
    const tc = await c.viem.getTestClient({ mode: 'hardhat' });
    const wallet = (await c.viem.getWalletClients())[7]!;
    if ((await client.getBalance({ address: requester })) === 0n) {
      const hash = await wallet.sendTransaction({
        to: requester,
        value: parseEther('1'),
      });
      assert.equal(
        (await client.waitForTransactionReceipt({ hash })).status,
        'success',
      );
    }
    await tc.impersonateAccount({ address: requester });
    cleanup.push(() => tc.stopImpersonatingAccount({ address: requester }));
    deliverers.set(chainId, async (payload, gas) => {
      const args = [recipient, payload] as const;
      try {
        await proxy.simulate.deliver(args, { account: requester, gas });
      } catch (error) {
        const reverted =
          error instanceof BaseError &&
          error.walk((c) => c instanceof ContractFunctionRevertedError);
        if (reverted instanceof ContractFunctionRevertedError)
          return { status: 'blocked', reason: reverted.shortMessage };
        throw error;
      }
      const hash = await proxy.write.deliver(args, { account: requester, gas });
      const receipt = await client.waitForTransactionReceipt({ hash });
      return {
        status: receipt.status === 'success' ? 'delivered' : 'blocked',
        hash,
      };
    });
  }
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS release (deployment TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS cursor (chain INTEGER PRIMARY KEY, height TEXT NOT NULL, block_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery (chain INTEGER NOT NULL, tx TEXT NOT NULL, idx INTEGER NOT NULL,
        status TEXT NOT NULL, hash TEXT, reason TEXT, PRIMARY KEY(chain,tx,idx));`);
    const existing = db.prepare('SELECT deployment FROM release').get();
    if (existing) assert.equal(existing.deployment, manifest.deploymentId);
    else
      db.prepare('INSERT INTO release VALUES (?)').run(manifest.deploymentId);

    if (automator) {
      await registerDelivery(
        coord.chainId,
        automator.address,
        automator.address,
        system.address,
      );
    }

    for (const route of manifest.routes) {
      const c = connection(route.chainId);
      const client = await c.viem.getPublicClient();
      assert.equal(await client.getChainId(), route.chainId);
      const router = await c.viem.getContractAt('PooledRouter', route.router);
      assert.equal(await router.read.deploymentId(), manifest.deploymentId);
      const [registeredRouter, token] = await coordinator.read.routes([
        BigInt(route.chainId),
      ]);
      assert(
        isAddressEqual(registeredRouter, route.router) &&
          isAddressEqual(token, route.token),
      );
      assert(isAddressEqual(await router.read.coordinator(), coord.address));
      assert(
        isAddressEqual(
          await router.read._SERVICE_PROVIDER(),
          route.callbackProxy,
        ),
      );
      assert.equal(
        (await client.getCode({ address: coord.address })) ?? '0x',
        '0x',
      );
      await registerDelivery(
        route.chainId,
        coord.address,
        route.router,
        route.callbackProxy,
      );
      const vaults = new Set(
        [
          route.poolVault,
          route.correctiveVault,
          ...route.merchantVaults.map((m) => m.vault),
        ].map((a) => getAddress(a)),
      );
      inputs.push({
        id: route.chainId,
        start: BigInt(route.startBlock),
        addresses: [route.router, route.token],
        sink: async (log) => {
          const [topic, a, b, d] = log.topics;
          const targets: Address[] = [];
          if (
            topic === toEventSelector(transfer) &&
            isAddressEqual(log.address, route.token)
          ) {
            const { args } = decodeEventLog({
              abi: [transfer],
              topics: log.topics,
              data: log.data,
            });
            if (vaults.has(args.from) || vaults.has(args.to))
              targets.push(coord.address);
            if (automator) {
              const tracker = await automator.read.trackers([
                BigInt(route.chainId),
                args.to,
              ]);
              if (tracker[2]) targets.push(automator.address);
            }
          } else if (
            topic === toEventSelector(merchantVaultCreated) &&
            isAddressEqual(log.address, route.router) &&
            automator
          ) {
            targets.push(automator.address);
          } else if (
            topic === toEventSelector(evidence) &&
            isAddressEqual(log.address, route.router)
          ) {
            const { args } = decodeEventLog({
              abi: [evidence],
              topics: log.topics,
              data: log.data,
            });
            if (
              args.deploymentId !== manifest.deploymentId ||
              !isAddressEqual(args.token, route.token)
            )
              return;
            if (!vaults.has(args.vault)) {
              if (args.kind > 1) return;
              // Resolve enrollment from both chains so restarting the relay
              // after vault creation needs no separate registry cursor.
              const id = await router.read.canonicalMerchant([args.vault], {
                blockNumber: log.blockNumber,
              });
              if (id === zeroHash || (args.kind === 0 && args.subject !== id))
                return;
              const [registered, enrolled] = await Promise.all([
                router.read.merchantVault([id], {
                  blockNumber: log.blockNumber,
                }),
                coordinator.read.merchantVaults([id, BigInt(route.chainId)]),
              ]);
              if (
                !isAddressEqual(registered, args.vault) ||
                !isAddressEqual(enrolled, args.vault)
              )
                return;
            }
            targets.push(coord.address);
          } else return;
          if (!targets.length) return;
          const record = {
            chainId: BigInt(route.chainId),
            contractAddress: log.address,
            topic0: BigInt(topic),
            topic1: BigInt(a ?? 0),
            topic2: BigInt(b ?? 0),
            topic3: BigInt(d ?? 0),
            data: log.data,
            blockNumber: log.blockNumber,
            blockHash: BigInt(log.blockHash),
            txHash: BigInt(log.transactionHash),
            logIndex: BigInt(log.logIndex),
            opCode: BigInt(log.topics.length),
          };
          let lastHash: Hex | undefined;
          for (const target of targets) {
            const hash = await system.write.relay([target, record], {
              account: relayWallet.account,
            });
            assert.equal(
              (await cclient.waitForTransactionReceipt({ hash })).status,
              'success',
            );
            lastHash = hash;
          }
          return {
            status: 'delivered',
            ...(lastHash !== undefined ? { hash: lastHash } : {}),
          };
        },
      });
    }
    inputs.unshift({
      id: coord.chainId,
      start: BigInt(coord.startBlock),
      addresses: [system.address],
      sink: async (log) => {
        if (log.topics[0] !== toEventSelector(request)) return;
        const { args } = decodeEventLog({
          abi: [request],
          topics: log.topics,
          data: log.data,
        });
        if (automator && isAddressEqual(args.requester, automator.address)) {
          assert(
            args.chainId === BigInt(coord.chainId) &&
              isAddressEqual(args.recipient, automator.address) &&
              args.payload.startsWith(continuationSelector),
            'Unexpected automator callback',
          );
          return deliverers.get(coord.chainId)!(args.payload, args.gasLimit);
        }
        if (!isAddressEqual(args.requester, coord.address)) return;
        const route = manifest.routes.find(
          (r) => BigInt(r.chainId) === args.chainId,
        );
        assert(
          route && isAddressEqual(route.router, args.recipient),
          'Request outside release registry',
        );
        return deliverers.get(route.chainId)!(args.payload, args.gasLimit);
      },
    });
  } catch (error) {
    db.close();
    await Promise.all(cleanup.map((fn) => fn()));
    throw error;
  }
  return {
    async tick() {
      let delivered = 0,
        blocked = 0;
      for (const { id, start, addresses, sink } of inputs) {
        const client = await connection(id).viem.getPublicClient();
        const prior = db
          .prepare('SELECT height,block_hash FROM cursor WHERE chain=?')
          .get(id);
        if (prior)
          assert.equal(
            (
              await client.getBlock({
                blockNumber: BigInt(String(prior.height)),
              })
            ).hash,
            prior.block_hash,
            'Local chain reset; select fresh deployment',
          );
        const from = prior ? BigInt(String(prior.height)) + 1n : start;
        const head = await client.getBlockNumber({ cacheTime: 0 });
        if (from > head) continue;
        const to = from + 127n < head ? from + 127n : head;
        const logs = await client.getLogs({
          address: addresses,
          fromBlock: from,
          toBlock: to,
        });
        for (const log of logs) {
          const key = [id, log.transactionHash, log.logIndex] as const;
          if (
            db
              .prepare(
                'SELECT 1 FROM delivery WHERE chain=? AND tx=? AND idx=?',
              )
              .get(...key)
          )
            continue;
          const result = await sink(log);
          if (!result) continue;
          db.prepare('INSERT INTO delivery VALUES (?,?,?,?,?,?)').run(
            ...key,
            result.status,
            result.hash ?? null,
            result.reason ?? null,
          );
          if (result.status === 'blocked') {
            blocked++;
            console.warn(
              'Local callback blocked',
              id,
              log.transactionHash,
              log.logIndex,
              result.reason ?? result.hash,
            );
          } else delivered++;
        }
        const block = await client.getBlock({ blockNumber: to });
        db.prepare('INSERT OR REPLACE INTO cursor VALUES (?,?,?)').run(
          id,
          to.toString(),
          block.hash,
        );
      }
      return { delivered, blocked };
    },
    async close() {
      db.close();
      await Promise.all(cleanup.map((fn) => fn()));
    },
  };
}
