// Runs against three fresh disposable local chains.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mnemonicToAccount } from 'viem/accounts';
import { toHex, type Address } from 'viem';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledAbis,
} from '@reactive402/shared/pooled';
import { withPooledBrowser } from './pooled-browser-process.js';

const mnemonic = 'test test test test test test test test test test test junk';
const service = mnemonicToAccount(mnemonic, { addressIndex: 8 });
const agent = mnemonicToAccount(mnemonic, { addressIndex: 9 });
process.env.AGENT_SERVICE_OWNER = service.address;

await withPooledBrowser(async (f) => {
  const d = f.deployment;
  const base = d.routes[0]!;
  const chain = f.chainAt(base.chainId);
  const router = { address: base.router, abi: pooledAbis.PooledRouter };
  const confirmed = async (hash: Address) =>
    assert.equal(
      (await chain.reader.waitForTransactionReceipt({ hash })).status,
      'success',
    );
  await confirmed(
    await chain.writer.writeContract({
      ...router,
      account: service,
      functionName: 'createMerchantVault',
    }),
  );
  const m = derivedPooledMerchant(d.deploymentId, service.address);
  const tip = await chain.reader.getBlock();
  const document = {
    deploymentId: d.deploymentId,
    merchantId: m.merchantId,
    owner: service.address,
    endpointId: 'report' as const,
    revision: '1',
    issuedAt: (tip.timestamp - 120n).toString(),
    expiresAt: (tip.timestamp + 86400n).toString(),
    acceptedChainIds: [base.chainId],
  };
  const endpoint = new URL(
    '/api/v02/merchants/' + m.merchantId + '/endpoint',
    f.appUrl,
  );
  const published = await fetch(endpoint, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      document,
      signature: await service.signMessage({
        message: merchantEndpointMessage(document),
      }),
    }),
  });
  assert.equal(published.status, 200, await published.text());
  await f.addBaseReceipts(agent.address, 1_010_000n);
  const directory = await mkdtemp(join(tmpdir(), 'tidepool-agent-'));
  try {
    const cli = () =>
      promisify(execFile)(
        'pnpm',
        [
          '--filter',
          '@reactive402/merchant-api',
          'exec',
          'node',
          '--import',
          'tsx',
          'src/agent-client.ts',
        ],
        {
          env: {
            ...process.env,
            AGENT_ENTRY_URL: new URL('/api/v02/agent', f.appUrl).href,
            AGENT_JOURNAL: join(directory, 'job.json'),
            AGENT_PRIVATE_KEY: toHex(agent.getHdKey().privateKey!),
            RPC_URLS_JSON: JSON.stringify(Object.fromEntries(f.urls)),
            AGENT_REQUEST_JSON: JSON.stringify({
              floor: '0',
              trigger: '10000',
              lot: '10000',
              maximumFee: '100',
              validityHours: 24,
              deposit: {
                chainId: base.chainId,
                amount: '1000000',
                minimumShares: '1',
              },
            }),
            AGENT_GAS_LIMITS_JSON: JSON.stringify(
              Object.fromEntries(
                [...f.urls.keys()].map((id) => [id, '1000000000000000000']),
              ),
            ),
          },
          timeout: 120_000,
        },
      );
    await cli();
    await cli();
    const db = new DatabaseSync(join(directory, 'job.json'), {
      readOnly: true,
    });
    const row = db.prepare('SELECT state FROM run WHERE id=1').get();
    db.close();
    const { job } = JSON.parse(String(row?.state)) as {
      job: {
        jobId: string;
        accessToken: string;
        paymentReceipt: { network: string; transaction: string };
      };
    };
    const serviceVault = await chain.reader.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [m.merchantId],
    });
    const receiptUrl = new URL(
      `/api/v02/merchants/${m.merchantId}/receipts`,
      f.appUrl,
    );
    const list = await fetch(receiptUrl);
    assert.equal(list.status, 200);
    const expectedReceipt = {
      chainId: base.chainId,
      transactionHash: job.paymentReceipt.transaction.toLowerCase(),
      vault: serviceVault,
      amount: '10000',
      service: 'Tidepool treasury setup',
    };
    assert.equal(job.paymentReceipt.network, `eip155:${base.chainId}`);
    assert.deepEqual((await list.json()).receipts, [expectedReceipt]);
    const detail = await fetch(
      receiptUrl.href + `/${base.chainId}/${expectedReceipt.transactionHash}`,
    );
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()).receipts, [expectedReceipt]);
    const statusUrl = new URL(
      '/api/v02/treasury-setups/' + job.jobId,
      f.appUrl,
    );
    const id = derivedPooledMerchant(d.deploymentId, agent.address).merchantId;
    const vault = await chain.reader.readContract({
      ...router,
      functionName: 'merchantVault',
      args: [id],
    });
    const register = {
      abi: pooledAbis.PoolShareRegister,
      address: d.pool.shareRegister,
    };
    await f.advanceEpoch();
    assert(
      (await f.chainAt(d.coordinator.chainId).reader.readContract({
        ...register,
        functionName: 'shares',
        args: [agent.address],
      })) > 0n,
    );
    await f.addBaseReceipts(vault, 10000n);
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      const intent = (await f.treasury()).intents.find(
        (i) =>
          i.terms.merchantId === id && i.allocated && i.status === 'COMPLETED',
      );
      if (intent) {
        const res = await fetch(statusUrl, {
          headers: { Authorization: 'Bearer ' + job.accessToken },
        });
        assert.equal(res.status, 200);
        const { status } = await res.json();
        if (
          status.sweep.matchId === intent.matchId &&
          status.sweep.sourceDebit &&
          status.sweep.destinationPayment &&
          status.sweep.allocation &&
          BigInt(status.liquidity.creditedShares ?? 0) > 0n
        ) {
          console.log('Local agent Sweep finalized', intent.matchId);
          return;
        }
      }
      await delay(750);
    }
    throw new Error('Timed out waiting for the agent Sweep');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 2000);
