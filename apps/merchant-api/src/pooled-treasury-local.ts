import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import {
  acceptanceRevisionJournal,
  PooledAcceptance,
  pooledAbis,
  pooledServiceEnvironment,
  type PooledNativeCost,
  type PooledSponsorshipCost,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import {
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  http,
  keccak256,
  isAddress,
  isAddressEqual,
  isHash,
  parseAbi,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mountAgentWorkerStatus } from './agent-status.js';
import {
  PooledJournal,
  blockPosition,
  event,
  stringify,
} from './pooled-journal.js';
import {
  PooledTreasury,
  type PooledTreasuryActions,
} from './pooled-treasury.js';

const nextRpcRequest = new Map<number, number>();
const env = await pooledServiceEnvironment(
  process.env,
  (path) => readFile(path, 'utf8'),
  false,
  async (chainId) => {
    const now = Date.now();
    const start = Math.max(now, nextRpcRequest.get(chainId) ?? now);
    nextRpcRequest.set(chainId, start + 200);
    if (start > now) await sleep(start - now);
  },
);
const { deployment, clients, chains, loadEndpoint } = env;
const { coordinator, deploymentId } = deployment;
const manifestDir = dirname(resolve(process.env.POOLED_DEPLOYMENT!));
const key = process.env.POOLED_OPERATOR_PRIVATE_KEY;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
  throw new Error('POOLED_OPERATOR_PRIVATE_KEY is required');
const account = privateKeyToAccount(key as Hex);
if (!isAddressEqual(account.address, deployment.operator))
  throw new Error('Wrong selected deployment operator');
if (
  deployment.release === 'pooled-testnet-002' &&
  process.env.ALLOW_TESTNET_SERVICE !== 'yes'
)
  throw new Error(
    'Set ALLOW_TESTNET_SERVICE=yes for the public treasury worker',
  );
const singleton = new DatabaseSync(
  resolve(manifestDir, 'treasury-writer.lock.sqlite'),
);
try {
  singleton.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
} catch {
  singleton.close();
  throw new Error('A treasury writer already owns this deployment');
}
const journal = new PooledJournal(
  process.env.POOLED_TREASURY_DB ?? resolve(manifestDir, 'treasury.sqlite'),
  deploymentId,
);
const acceptance = new PooledAcceptance(
  deployment,
  clients,
  loadEndpoint,
  acceptanceRevisionJournal(journal.db),
);
const wallets = new Map(
  [...chains].map(([id, chain]) => [
    id,
    createWalletClient({ chain, account, transport: http() }),
  ]),
);
const coord = {
  abi: pooledAbis.PooledCoordinator,
  address: coordinator.address,
} as const;
const cc = clients.get(coordinator.chainId)!;
const Request = parseAbi([
  'event Request(address indexed requester,uint256 chainId,address recipient,uint64 gasLimit,bytes payload)',
]);
const recovery = new Set([
  'redeliver',
  'requestStatus',
  'expire',
  'claim',
  'claimExit',
  'retryEpoch',
  'coverDebt',
]);

async function gas(chainId: number, hash: Hex) {
  const client = clients.get(chainId)!;
  const receipt = await client.getTransactionReceipt({ hash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (block.hash !== receipt.blockHash)
    throw new Error('Gas receipt is no longer canonical');
  return {
    chainId,
    transactionHash: hash,
    unit: 'wei' as const,
    nativeFee: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    status: receipt.status,
    observation: { ...blockPosition(chainId, block), txHash: hash },
  };
}

type PendingWrite = { chainId: number; action: string; hash: Hex; raw: Hex };

async function finishWrite(id: string, row: PendingWrite) {
  const client = clients.get(row.chainId)!;
  // Raw replay has the original nonce and hash even after a restart or an RPC timeout.
  try {
    await client.sendRawTransaction({ serializedTransaction: row.raw });
  } catch {
    // The receipt decides whether this or a prior broadcast succeeded.
  }
  await client.waitForTransactionReceipt({ hash: row.hash, timeout: 5000 });
  const r = await gas(row.chainId, row.hash);
  journal.set('costs', row.chainId + ':' + row.hash, {
    ...r,
    action: row.action,
    category: r.status === 'success' ? 'overhead' : 'failure',
  });
  journal.set('writes_done', id, row.hash);
  if (r.status !== 'success')
    throw new Error('Treasury action reverted ' + row.hash);
  return row.hash;
}

const writeQueue = new Map<number, Promise<unknown>>();
function spend(
  chainId: number,
  action: string,
  id: string,
  to: Hex,
  data: Hex,
) {
  const pending = (writeQueue.get(chainId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const recorded = journal.get<PendingWrite>('pending_writes', id);
      if (recorded) return finishWrite(id, recorded);
      const client = clients.get(chainId)!;
      await client.call({ account: account.address, to, data });
      const wallet = wallets.get(chainId)!;
      const eip1559 =
        deployment.release === 'pooled-testnet-002' &&
        chainId === coordinator.chainId;
      const block = eip1559 ? await client.getBlock() : null;
      const request = await wallet.prepareTransactionRequest({
        account,
        to,
        data,
        type: 'eip1559',
        ...(block?.baseFeePerGas != null
          ? {
              maxPriorityFeePerGas: 1n,
              maxFeePerGas: block.baseFeePerGas * 2n + 1n,
            }
          : {}),
      });
      const balance = await client.getBalance({ address: account.address });
      if (balance < request.gas * request.maxFeePerGas)
        throw new Error(
          'Operator wallet cannot cover the estimated transaction fee',
        );
      const raw = await account.signTransaction(request);
      const row = { chainId, action, raw, hash: keccak256(raw) };
      journal.set('pending_writes', id, row);
      return finishWrite(id, row);
    });
  writeQueue.set(chainId, pending);
  return pending;
}

async function recoverWrites() {
  if (
    (await cc.getChainId()) !== coordinator.chainId ||
    (await cc.readContract({ ...coord, functionName: 'deploymentId' })) !==
      deploymentId
  )
    throw new Error(
      'Treasury write recovery needs the original coordinator deployment',
    );
  const pending = journal.db
    .prepare(
      `SELECT key,value FROM pooled_state AS writes
    WHERE writes.release=? AND writes.space='pending_writes' AND NOT EXISTS
      (SELECT 1 FROM pooled_state AS done WHERE done.release=writes.release AND done.space='writes_done' AND done.key=writes.key)`,
    )
    .all(deploymentId);
  for (const { key, value } of pending)
    await finishWrite(
      String(key),
      JSON.parse(String(value)) as PendingWrite,
    ).catch(() => undefined);
}

const actions: PooledTreasuryActions = {
  enroll: (owner, chainId, vault, id) =>
    spend(
      coordinator.chainId,
      'enrollMerchant',
      id,
      coord.address,
      encodeFunctionData({
        abi: coord.abi,
        functionName: 'enrollMerchant',
        args: [owner, BigInt(chainId), vault],
      }),
    ),
  reconcile: (chainId, vault, id) =>
    spend(
      coordinator.chainId,
      'reconcile',
      id,
      coord.address,
      encodeFunctionData({
        abi: coord.abi,
        functionName: 'reconcile',
        args: [BigInt(chainId), vault],
      }),
    ),
  open: (terms, limits, sig, id) =>
    spend(
      coordinator.chainId,
      'openIntent',
      id,
      coord.address,
      encodeFunctionData({
        abi: coord.abi,
        functionName: 'openIntent',
        args: [terms, limits, sig],
      }),
    ),
  collect: (chainId, address, matchId, id) =>
    spend(
      chainId,
      'collectFee',
      id,
      address,
      encodeFunctionData({
        abi: pooledAbis.PoolVault,
        functionName: 'collectFee',
        args: [matchId],
      }),
    ),
};

function readRows<T>(path: string, sql: string): T[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    return db.prepare(sql).all() as T[];
  } catch (error) {
    if (
      error instanceof Error &&
      /unable to open database|no such table/.test(error.message)
    )
      return [];
    throw error;
  } finally {
    db?.close();
  }
}

async function readAccounting() {
  const costs: PooledNativeCost[] = journal.db
    .prepare("SELECT value FROM pooled_state WHERE release=? AND space='costs'")
    .all(deploymentId)
    .map((row) => JSON.parse(String(row.value)));
  const transfers = readRows<{
    chain: number;
    tx: Hex;
    idx: number;
    hash: Hex | null;
    status: string;
    reason: string | null;
  }>(
    process.env.POOLED_RELAY_DB ?? resolve(manifestDir, 'relay.sqlite'),
    'SELECT * FROM delivery',
  );
  const known = new Map(
    [...clients.keys()].map((chain) => [
      chain,
      new Map(
        journal
          .logs(chain)
          .map((row) => [row.txHash + ':' + row.logIndex, row]),
      ),
    ]),
  );
  const counted = new Set<string>();
  for (const source of transfers) {
    const origin = known.get(source.chain)?.get(source.tx + ':' + source.idx);
    if (!origin) continue;
    let chainId = coordinator.chainId;
    let action = 'relay';
    let category: PooledNativeCost['category'] = 'ordinary_reaction';
    if (source.chain === coordinator.chainId) {
      const request = event(origin, Request, 'Request');
      if (
        !request ||
        !isAddressEqual(origin.emitter, coordinator.system) ||
        !isAddressEqual(request.requester, coordinator.address)
      )
        continue;
      chainId = Number(request.chainId);
      const route = deployment.routes.find((r) => r.chainId === chainId);
      if (!route || !isAddressEqual(route.router, request.recipient)) continue;
      action = decodeFunctionData({
        abi: pooledAbis.PooledRouter,
        data: request.payload,
      }).functionName;
      const trigger = await cc.getTransaction({ hash: source.tx });
      const fn =
        trigger.to && isAddressEqual(trigger.to, coordinator.address)
          ? decodeFunctionData({
              abi: pooledAbis.PooledCoordinator,
              data: trigger.input,
            }).functionName
          : null;
      category =
        fn && recovery.has(fn) ? 'manual_recovery' : 'incremental_callback';
    }
    if (!source.hash) {
      if (source.status === 'blocked')
        costs.push({
          category: 'failure',
          action,
          chainId,
          nativeFee: null,
          unit: 'wei',
          origin,
          status: 'blocked',
          reason: source.reason,
        });
      continue;
    }
    const id = chainId + ':' + source.hash;
    if (counted.has(id)) continue;
    counted.add(id);
    const cached = journal.get<Awaited<ReturnType<typeof gas>>>(
      'relay_gas',
      id,
    );
    const receipt = cached ?? (await gas(chainId, source.hash));
    if (!cached) journal.set('relay_gas', id, receipt);
    costs.push({
      ...receipt,
      action,
      category: receipt.status === 'reverted' ? 'failure' : category,
    });
  }
  const sponsorship = readRows<{
    merchantId: Hex;
    chainId: number;
    transactionHash: Hex;
    blockNumber: string;
    blockHash: Hex;
    nativeFee: string;
    status: string;
  }>(
    process.env.COORDINATION_DB ?? 'facilitator.sqlite',
    `
      SELECT s.merchant_id AS merchantId, r.chain_id AS chainId, r.tx_hash AS transactionHash,
             r.block_number AS blockNumber, r.block_hash AS blockHash, r.native_fee AS nativeFee, r.status
      FROM sponsorship_receipts r JOIN payment_scopes s ON s.id=r.payment_id`,
  )
    .filter((r) =>
      deployment.routes.some((route) => route.chainId === r.chainId),
    )
    .map((r): PooledSponsorshipCost => ({
      ...r,
      category: 'facilitator_sponsorship',
      unit: 'wei',
    }));
  const sponsor = process.env.POOLED_SPONSOR_ADDRESS;
  if (sponsor !== undefined && !isAddress(sponsor))
    throw new Error('Invalid local sponsor address');
  const sponsorFunding = await Promise.all(
    deployment.routes.map(
      async ({
        chainId,
      }): Promise<PooledTreasuryView['sponsorFunding'][number]> => {
        if (!sponsor)
          return {
            chainId,
            address: null,
            nativeBalance: null,
            unit: 'wei',
            state: 'unknown',
            observation: null,
          };
        const client = clients.get(chainId)!;
        const block = await client.getBlock({ blockTag: 'latest' });
        const nativeBalance = await client.getBalance({
          address: sponsor,
          blockNumber: block.number,
        });
        return {
          chainId,
          address: sponsor,
          nativeBalance: nativeBalance.toString(),
          unit: 'wei',
          state: 'ready',
          observation: blockPosition(chainId, block),
        };
      },
    ),
  );
  return { costs, sponsorship, sponsorFunding };
}

const worker = new PooledTreasury(
  deployment,
  clients,
  acceptance,
  journal,
  actions,
  readAccounting,
  process.env.POOLED_ENDPOINT_DIRECTORY,
);
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '12kb' }));
app.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
let workerError: string | null = 'indexing';
mountAgentWorkerStatus(app, deployment, journal, clients, () => workerError);
app.get('/health', (_req, res) => {
  res.json({ status: 'running' });
});
app.get('/treasury', (_req, res) => {
  const view = journal.get<PooledTreasuryView>('view', 'latest');
  if (!view || workerError) {
    res.status(503).json({
      state: view ? 'stale' : 'unknown',
      deploymentId,
      reason: workerError ?? 'indexing',
    });
    return;
  }
  res.json(view);
});

function atomic(input: unknown) {
  if (
    typeof input !== 'string' ||
    !/^(0|[1-9][0-9]{0,77})$/.test(input) ||
    BigInt(input) >= 2n ** 256n
  )
    throw new Error('Expected unsigned decimal atomic amount');
  return BigInt(input);
}

app.post('/treasury/corrective/quote', async (req, res) => {
  const { sourceChainId, amount, minimumNet, maximumFee, nonce } =
    req.body as Record<string, unknown>;
  if (
    typeof sourceChainId !== 'number' ||
    typeof nonce !== 'string' ||
    !isHash(nonce)
  )
    throw new Error('Invalid corrective quote request');
  const result = await worker.quoteCorrective({
    sourceChainId,
    amount: atomic(amount),
    minimumNet: atomic(minimumNet),
    maximumFee: atomic(maximumFee),
    nonce,
  });
  res
    .status('reason' in result ? 409 : 200)
    .type('json')
    .send(stringify(result));
});
app.post('/treasury/corrective/submit', async (req, res) => {
  const { digest, signature } = req.body as Record<string, unknown>;
  if (
    typeof digest !== 'string' ||
    !isHash(digest) ||
    typeof signature !== 'string' ||
    !/^0x[0-9a-fA-F]{130}$/.test(signature)
  )
    throw new Error('Invalid signed corrective quote');
  const result = await worker.submitCorrective(digest, signature as Hex);
  res
    .status('reason' in result ? 409 : 200)
    .type('json')
    .send(stringify(result));
});
const errors: express.ErrorRequestHandler = (_error, _req, res, _next) => {
  void _next;
  res.status(400).json({ error: 'invalid_or_unavailable_request' });
};
app.use(errors);

let stopping = false;
let timer: NodeJS.Timeout | undefined;
let task: Promise<void> | undefined;
const pollInterval =
  deployment.release === 'pooled-testnet-002' ? 12_000 : 1500;
let delay = pollInterval;
function tick() {
  task = (async () => {
    try {
      await recoverWrites();
      await worker.synchronize();
      workerError = null;
      delay = pollInterval;
    } catch (error) {
      const cause = error as {
        name?: string;
        shortMessage?: string;
        message?: string;
        details?: string;
      } | null;
      const rateLimited = /rate limit|\b429\b/i.test(
        `${cause?.name ?? ''} ${cause?.message ?? ''} ${cause?.details ?? ''}`,
      );
      delay = rateLimited ? Math.min(delay * 2, 60_000) : pollInterval;
      if (workerError !== 'reconciliation_unavailable') {
        const summary = [
          cause?.name,
          cause?.shortMessage ?? cause?.message,
          cause?.details,
        ]
          .filter(Boolean)
          .map((line) =>
            line!.split('\n')[0]!.replace(/https?:\/\/\S+/gi, '[RPC URL]'),
          )
          .join(' · ');
        console.error(
          `Treasury reconciliation failed: ${summary || 'unknown error'}. Retrying in ${delay / 1000}s.`,
        );
      }
      workerError = 'reconciliation_unavailable';
    } finally {
      if (!stopping) timer = setTimeout(tick, delay);
    }
  })();
}
tick();
const server = app.listen(
  Number(process.env.POOLED_TREASURY_PORT ?? 3003),
  '127.0.0.1',
  () => {
    console.log('Pooled treasury service listening on loopback');
  },
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    stopping = true;
    clearTimeout(timer);
    server.close(() => {
      void Promise.resolve(task).finally(() => {
        journal.close();
        singleton.close();
      });
    });
  });
