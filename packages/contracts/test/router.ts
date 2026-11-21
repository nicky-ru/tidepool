import { test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import {
  encodeFunctionData,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { hashMatch, type MatchTerms } from '@reactive402/shared';

async function setup(source = true) {
  const connection = await network.create();
  const { viem } = connection;
  const wallets = await viem.getWalletClients();
  const [merchant, maker, operator, coordinator, stranger] = wallets;
  assert(merchant && maker && operator && coordinator && stranger);
  const coordinatorAccount = coordinator.account;
  const token = await viem.deployContract('RouterTestToken');
  const proxy = await viem.deployContract('RouterTestProxy');
  const router = await viem.deployContract('Router', [
    proxy.address,
    coordinator.account.address,
    5318007n,
    token.address,
    merchant.account.address,
    maker.account.address,
    operator.account.address,
  ]);
  await router.write.createVault();
  await router.write.createVault({ account: maker.account });
  const merchantVault = await viem.getContractAt(
    'Vault',
    await router.read.merchantVault(),
  );
  const makerVault = await viem.getContractAt(
    'Vault',
    await router.read.makerVault(),
  );
  const publicClient = await viem.getPublicClient();
  const chainId = BigInt(await publicClient.getChainId());
  const block = await publicClient.getBlock();
  const terms: MatchTerms = {
    coordinatorChainId: 5318007n,
    coordinator: coordinator.account.address,
    nonce: 1n,
    revision: 1n,
    sourceChainId: source ? chainId : chainId + 1n,
    destinationChainId: source ? chainId + 1n : chainId,
    sourceRouter: source
      ? router.address
      : '0x0000000000000000000000000000000000000100',
    destinationRouter: source
      ? '0x0000000000000000000000000000000000000101'
      : router.address,
    sourceToken: source
      ? token.address
      : '0x0000000000000000000000000000000000000102',
    destinationToken: source
      ? '0x0000000000000000000000000000000000000103'
      : token.address,
    sourceMerchant: source
      ? merchantVault.address
      : '0x0000000000000000000000000000000000000104',
    sourceMaker: source
      ? makerVault.address
      : '0x0000000000000000000000000000000000000105',
    destinationMerchant: source
      ? '0x0000000000000000000000000000000000000106'
      : merchantVault.address,
    destinationMaker: source
      ? '0x0000000000000000000000000000000000000107'
      : makerVault.address,
    gross: 10_000_000n,
    net: 9_950_000n,
    spread: 50_000n,
    deadline: block.timestamp + 300n,
  };
  async function deliver(payload: Hex) {
    const hash = await proxy.write.deliver([router.address, payload], {
      account: coordinatorAccount,
    });
    return publicClient.waitForTransactionReceipt({ hash });
  }
  async function report(generation: bigint, id: Hex = `0x${'00'.repeat(32)}`) {
    return deliver(
      encodeFunctionData({
        abi: router.abi,
        functionName: 'requestReport',
        args: [zeroAddress, generation, id],
      }),
    );
  }
  async function prepare(t = terms) {
    return deliver(
      encodeFunctionData({
        abi: router.abi,
        functionName: 'prepare',
        args: [zeroAddress, t],
      }),
    );
  }
  async function decide(decision: 1 | 2, t = terms) {
    return deliver(
      encodeFunctionData({
        abi: router.abi,
        functionName: 'decide',
        args: [zeroAddress, t, decision],
      }),
    );
  }
  await report(1n);
  await token.write.mint([
    source ? merchantVault.address : makerVault.address,
    10_000_000n,
  ]);
  return {
    ...connection,
    viem,
    publicClient,
    merchant,
    maker,
    operator,
    coordinator,
    stranger,
    token,
    proxy,
    router,
    merchantVault,
    makerVault,
    terms,
    id: hashMatch(terms),
    deliver,
    report,
    prepare,
    decide,
  };
}

void test('both callback guards and owner/custody guards reject forgery', async () => {
  const s = await setup();
  await assert.rejects(
    s.router.write.prepare([s.coordinator.account.address, s.terms], {
      account: s.coordinator.account,
    }),
  );
  const payload = encodeFunctionData({
    abi: s.router.abi,
    functionName: 'prepare',
    args: [s.coordinator.account.address, s.terms],
  });
  await assert.rejects(
    s.proxy.write.deliver([s.router.address, payload], {
      account: s.stranger.account,
    }),
  );
  await assert.rejects(
    s.router.write.createVault({ account: s.stranger.account }),
  );
  await assert.rejects(s.router.write.createVault());
  await assert.rejects(
    s.merchantVault.write.withdraw([s.stranger.account.address, 1n], {
      account: s.stranger.account,
    }),
  );
  await assert.rejects(
    s.merchantVault.write.reserve([s.id, s.stranger.account.address, 1n]),
  );
  await assert.rejects(s.merchantVault.write.release([s.id]));
  await assert.rejects(s.merchantVault.write.pay([s.id]));
  await assert.rejects(
    s.router.write.withdrawFromVault([s.stranger.account.address, 1n]),
  );
  await assert.rejects(
    s.router.write.coverDebt({ account: s.stranger.account }),
  );
  // Payload's forged first argument is replaced with the actual coordinator.
  await s.deliver(
    encodeFunctionData({
      abi: s.router.abi,
      functionName: 'prepare',
      args: [s.stranger.account.address, s.terms],
    }),
  );
  assert.equal(await s.router.read.status([s.id]), 1);
});

void test('malformed domain, chain/token/vault and economics never reserve', async () => {
  const s = await setup();
  const changes: Partial<MatchTerms>[] = [
    { coordinatorChainId: 1n },
    { coordinator: s.stranger.account.address },
    { sourceChainId: 1n },
    { sourceRouter: s.stranger.account.address },
    { sourceToken: s.stranger.account.address },
    { sourceMerchant: s.stranger.account.address },
    { sourceMaker: zeroAddress },
    { gross: 4_999_999n },
    { net: 10_000_000n },
    { spread: 1n },
    { nonce: 0n },
    { revision: 0n },
  ];
  for (const change of changes)
    await assert.rejects(s.prepare({ ...s.terms, ...change }));
  assert.equal(await s.merchantVault.read.reserved(), 0n);
  await assert.rejects(s.decide(1));
  assert.equal(await s.router.read.status([s.id]), 0);
});

void test('each local leg pays its exact amount and replays emit fresh balances only', async () => {
  for (const source of [true, false]) {
    const s = await setup(source);
    const payer = source ? s.merchantVault : s.makerVault;
    const recipient = source ? s.makerVault : s.merchantVault;
    const amount = source ? 10_000_000n : 9_950_000n;
    await s.prepare();
    await s.prepare();
    assert.equal(await payer.read.reserved(), amount);
    await s.decide(1);
    assert.equal(await s.token.read.balanceOf([recipient.address]), amount);
    await s.token.write.mint([recipient.address, 1_000_000n]);
    const receipt = await s.decide(1);
    const reports = parseEventLogs({
      abi: s.router.abi,
      eventName: 'Report',
      logs: receipt.logs,
    });
    assert.equal(reports.length, 1);
    const report = reports[0]!.args;
    assert.equal(
      source ? report.makerBalance : report.merchantBalance,
      amount + 1_000_000n,
    );
    assert.equal(report.state, 5);
    const transfers = parseEventLogs({
      abi: s.token.abi,
      eventName: 'Transfer',
      logs: receipt.logs,
    });
    assert.equal(transfers.length, 0);
    await s.router.write.claim([s.id], { account: s.maker.account });
    assert.equal(
      await s.token.read.balanceOf([recipient.address]),
      amount + 1_000_000n,
    );
    assert.equal(await payer.read.reserved(), 0n);
  }
});

void test('withdrawal reports cover paired and self transfers in one origin transaction', async () => {
  const s = await setup();
  for (const [recipient, amount, expectedMerchant, expectedMaker] of [
    [s.merchantVault.address, 5_000_000n, 10_000_000n, 0n],
    [s.makerVault.address, 2_000_000n, 8_000_000n, 2_000_000n],
    [s.stranger.account.address, 1_000_000n, 7_000_000n, 2_000_000n],
  ] as [Address, bigint, bigint, bigint][]) {
    const hash = await s.merchantVault.write.withdraw([recipient, amount]);
    const receipt = await s.publicClient.waitForTransactionReceipt({ hash });
    const transfers = parseEventLogs({
      abi: s.token.abi,
      eventName: 'Transfer',
      logs: receipt.logs,
    });
    const reports = parseEventLogs({
      abi: s.router.abi,
      eventName: 'Report',
      logs: receipt.logs,
    });
    assert.equal(transfers.length, 1);
    assert.equal(reports.length, 1);
    assert(reports[0]!.logIndex > transfers[0]!.logIndex);
    assert.equal(reports[0]!.args.merchantBalance, expectedMerchant);
    assert.equal(reports[0]!.args.makerBalance, expectedMaker);
  }
});

void test('pre-funded discovery and reordered generations preserve exact snapshots', async () => {
  const s = await setup();
  const receipt = await s.report(4n);
  let reports = parseEventLogs({
    abi: s.router.abi,
    eventName: 'Report',
    logs: receipt.logs,
  });
  assert.equal(reports[0]!.args.merchantBalance, 10_000_000n);
  await s.token.write.mint([s.makerVault.address, 12n]);
  reports = parseEventLogs({
    abi: s.router.abi,
    eventName: 'Report',
    logs: (await s.report(2n)).logs,
  });
  assert.equal(reports[0]!.args.generation, 4n);
  assert.equal(reports[0]!.args.makerBalance, 12n);
});

void test('delivery debt and token failure have different recovery paths', async () => {
  const s = await setup();
  await s.prepare();
  await s.proxy.write.setDebt([s.router.address, 1n]);
  await assert.rejects(s.decide(1));
  assert.equal(await s.router.read.status([s.id]), 1);
  await s.router.write.fundReserve({ value: 1n });
  await s.token.write.setFailure([1]);
  await s.decide(1);
  assert.equal(await s.router.read.status([s.id]), 4);
  await assert.rejects(
    s.router.write.claim([s.id], { account: s.stranger.account }),
  );
  await s.token.write.setFailure([0]);
  await s.router.write.claim([s.id], { account: s.operator.account });
  assert.equal(await s.router.read.status([s.id]), 5);
  assert.equal(
    await s.token.read.balanceOf([s.makerVault.address]),
    10_000_000n,
  );
});
