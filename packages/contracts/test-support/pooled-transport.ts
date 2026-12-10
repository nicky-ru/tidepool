import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { network } from 'hardhat';
import {
  decodeFunctionData,
  parseEventLogs,
  toEventSelector,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { deployPooledLocal } from '../scripts/pooled-local.js';

export async function poolFixture(ctx: TestContext) {
  const chains = await Promise.all(
    ['lasnaLocalV02', 'baseLocalV02', 'unichainLocalV02'].map((name) =>
      network.create({ network: name }),
    ),
  );
  const [cc, base, uni] = chains;
  assert(cc && base && uni);
  ctx.after(async () => {
    for (const c of chains) await c.close();
  });
  const manifest = await deployPooledLocal({
    coordinatorChain: cc,
    paymentChains: [base, uni],
  });
  const coordinator = await cc.viem.getContractAt(
    'PooledCoordinator',
    manifest.coordinator.address,
  );
  const register = await cc.viem.getContractAt(
    'PoolShareRegister',
    manifest.pool.shareRegister,
  );
  const system = await cc.viem.getContractAt(
    'CoordinatorSystem',
    manifest.coordinator.system as Hex,
  );
  const client = await cc.viem.getPublicClient();
  const coordinatorTestClient = await cc.viem.getTestClient();
  const accounts = await cc.viem.getWalletClients();
  const routes = await Promise.all(
    [base, uni].map(async (c, idx) => {
      const r = manifest.routes[idx]!;
      const tc = await c.viem.getTestClient();
      await tc.impersonateAccount({ address: coordinator.address });
      await tc.setBalance({ address: coordinator.address, value: 10n ** 18n });
      return {
        ...r,
        client: await c.viem.getPublicClient(),
        token: await c.viem.getContractAt('AuthorizationToken', r.token),
        vault: await c.viem.getContractAt('PoolVault', r.poolVault),
        router: await c.viem.getContractAt('PooledRouter', r.router),
        proxy: await c.viem.getContractAt('RouterTestProxy', r.callbackProxy),
        c,
        accounts: await c.viem.getWalletClients(),
      };
    }),
  );
  type Route = (typeof routes)[number];
  async function mined(c: PublicClient, hash: Hex) {
    const r = await c.waitForTransactionReceipt({ hash });
    assert.equal(r.status, 'success');
    return r;
  }
  const confirmed = (hash: Hex) => mined(client, hash);
  function requestEvents(r: TransactionReceipt) {
    return parseEventLogs({
      abi: system.abi,
      eventName: 'Request',
      logs: r.logs,
    }).map(({ address, args }) => {
      assert.equal(address.toLowerCase(), system.address.toLowerCase());
      return args;
    });
  }
  function requests(r: TransactionReceipt) {
    return requestEvents(r)
      .filter(({ chainId }) => chainId !== BigInt(manifest.coordinator.chainId))
      .map((args) => {
        assert.equal(
          args.requester.toLowerCase(),
          coordinator.address.toLowerCase(),
        );
        const route = routes.find((v) => BigInt(v.chainId) === args.chainId)!;
        assert.equal(
          route.router.address.toLowerCase(),
          args.recipient.toLowerCase(),
        );
        return {
          route,
          payload: args.payload,
          gas: args.gasLimit,
          method: decodeFunctionData({
            abi: route.router.abi,
            data: args.payload,
          }).functionName,
        };
      });
  }
  function continuations(r: TransactionReceipt) {
    return requestEvents(r)
      .filter(({ chainId }) => chainId === BigInt(manifest.coordinator.chainId))
      .map((request) => {
        assert.equal(
          request.requester.toLowerCase(),
          manifest.coordinator.automator?.toLowerCase(),
        );
        assert.equal(request.recipient, request.requester);
        return request;
      });
  }
  async function deliverContinuation(
    request: ReturnType<typeof continuations>[number],
  ) {
    await coordinatorTestClient.impersonateAccount({
      address: request.requester,
    });
    await coordinatorTestClient.setBalance({
      address: request.requester,
      value: 10n ** 18n,
    });
    return confirmed(
      await system.write.deliver([request.recipient, request.payload], {
        account: request.requester,
        gas: request.gasLimit,
      }),
    );
  }
  async function deliver(q: ReturnType<typeof requests>[number]) {
    return mined(
      q.route.client,
      await q.route.proxy.write.deliver([q.route.router.address, q.payload], {
        account: coordinator.address,
        gas: q.gas,
      }),
    );
  }
  async function observeReceipts(
    route: Route,
    r: TransactionReceipt,
    gas?: bigint,
  ) {
    const result: TransactionReceipt[] = [];
    for (const log of r.logs) {
      const [a, b, c, d] = log.topics;
      if (
        a !==
          toEventSelector(
            'Evidence(bytes32,address,address,bytes32,uint8,bytes)',
          ) &&
        a !== toEventSelector('Transfer(address,address,uint256)')
      )
        continue;
      assert(
        log.blockHash &&
          log.transactionHash &&
          a &&
          log.logIndex !== null &&
          log.blockNumber !== null,
      );
      result.push(
        await confirmed(
          await system.write.relay(
            [
              coordinator.address,
              {
                chainId: BigInt(route.chainId),
                contractAddress: log.address,
                topic0: BigInt(a),
                topic1: BigInt(b ?? 0),
                topic2: BigInt(c ?? 0),
                topic3: BigInt(d ?? 0),
                data: log.data,
                blockNumber: log.blockNumber,
                blockHash: BigInt(log.blockHash),
                txHash: BigInt(log.transactionHash),
                logIndex: BigInt(log.logIndex),
                opCode: 1n,
              },
            ],
            gas === undefined ? {} : { gas },
          ),
        ),
      );
    }
    return result;
  }
  async function observe(route: Route, r: TransactionReceipt, gas?: bigint) {
    return (await observeReceipts(route, r, gas)).flatMap(requests);
  }
  async function flow(hash: Hex) {
    const queue = requests(await confirmed(hash));
    for (let i = 0; i < queue.length; ++i) {
      assert(i < 32, 'bounded callback convergence');
      const q = queue[i]!;
      queue.push(...(await observe(q.route, await deliver(q))));
    }
  }
  for (const entry of manifest.journal.filter((j) =>
    ['bindPoolVault', 'bindMerchant', 'bindCorrective'].includes(j.action),
  ))
    await flow(entry.transactionHash);
  async function deposit(i: number, index: number, n: bigint, minimum = 1n) {
    const route = routes[i]!,
      a = route.accounts[index]!.account;
    await mined(route.client, await route.token.write.mint([a.address, n]));
    await mined(
      route.client,
      await route.token.write.approve([route.poolVault, n], { account: a }),
    );
    const r = await mined(
      route.client,
      await route.vault.write.queueDeposit([n, minimum], { account: a }),
    );
    return parseEventLogs({
      abi: route.vault.abi,
      eventName: 'DepositQueued',
      logs: r.logs,
    })[0]!.args.id;
  }
  async function epoch() {
    await flow(await register.write.closeEpoch());
    await flow(await register.write.priceEpoch());
    assert.equal(await register.read.phase(), 0);
  }
  return {
    manifest,
    coordinator,
    register,
    system,
    accounts,
    client,
    cc,
    routes,
    requests,
    continuations,
    deliver,
    deliverContinuation,
    observe,
    observeReceipts,
    mined,
    confirmed,
    flow,
    epoch,
    deposit,
  };
}
