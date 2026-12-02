import type { Express } from 'express';
import {
  derivedPooledMerchant,
  pooledAbis,
  type PooledDeployment,
  type PooledIntentView,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import {
  decodeAbiParameters,
  erc20Abi,
  getAbiItem,
  isAddress,
  isAddressEqual,
  isHash,
  parseEventLogs,
  type Hex,
  type PublicClient,
} from 'viem';
import type { AgentPlan } from './agent-actions.js';
import { event, type PooledJournal } from './pooled-journal.js';

async function paymentReceipt(
  d: PooledDeployment,
  journal: PooledJournal,
  rpc: PublicClient,
  fill: PooledIntentView,
  source: boolean,
) {
  const t = fill.terms;
  const route = d.routes.find(
    (r) =>
      r.chainId === Number(source ? t.sourceChainId : t.destinationChainId),
  )!;
  const from = source ? t.sourceVault : t.destinationPoolVault;
  const to = source ? t.sourcePoolVault : t.destinationRecipient;
  const amount = BigInt(source ? t.grossDebit : t.netCredit);
  const abi = pooledAbis.PooledRouter;
  for (const row of journal.logs(route.chainId, route.router)) {
    const log = event(row, abi, 'Evidence');
    if (
      !log ||
      log.kind !== 1 ||
      log.deploymentId !== d.deploymentId ||
      log.subject !== fill.matchId ||
      !isAddressEqual(log.token, route.token) ||
      !isAddressEqual(log.vault, from)
    )
      continue;
    const [vault, recipient, value, state] = decodeAbiParameters(
      getAbiItem({ abi, name: 'legs' }).outputs,
      log.data,
    );
    if (
      state !== 5 ||
      value !== amount ||
      !isAddressEqual(vault, from) ||
      !isAddressEqual(recipient, to)
    )
      continue;
    // Report/redelivery logs can also say PAID. Link the actual transfer.
    const receipt = await rpc.getTransactionReceipt({ hash: row.txHash });
    if (receipt.status !== 'success' || receipt.blockHash !== row.blockHash)
      continue;
    const transfer = parseEventLogs({
      abi: erc20Abi,
      eventName: 'Transfer',
      logs: receipt.logs.filter((l) => isAddressEqual(l.address, route.token)),
    }).find(
      (l) =>
        isAddressEqual(l.args.from, from) &&
        isAddressEqual(l.args.to, to) &&
        l.args.value === amount,
    );
    if (transfer)
      return {
        chainId: route.chainId,
        transactionHash: row.txHash,
        blockHash: row.blockHash,
        logIndex: transfer.logIndex,
        amount: amount.toString(),
        from,
        to,
      };
  }
  return null;
}

export function mountAgentWorkerStatus(
  app: Express,
  d: PooledDeployment,
  journal: PooledJournal,
  clients: ReadonlyMap<number, PublicClient>,
  error: () => string | null,
) {
  app.get('/treasury/agent/:owner/:revision', async (req, res) => {
    const { owner, revision } = req.params;
    const deposit = req.query.deposit,
      chainId = Number(req.query.chainId);
    const route = d.routes.find((r) => r.chainId === chainId);
    if (
      !isAddress(owner) ||
      !/^[1-9]\d{0,77}$/.test(revision) ||
      (deposit !== undefined &&
        (typeof deposit !== 'string' || !isHash(deposit) || !route))
    ) {
      res.status(400).json({ error: 'invalid_status_parameters' });
      return;
    }
    try {
      const view = journal.get<PooledTreasuryView>('view', 'latest');
      if (
        !view ||
        error() ||
        view.deploymentId !== d.deploymentId ||
        BigInt(view.timestamp) + BigInt(view.quoteInputs.freshnessSeconds) <
          BigInt(Math.floor(Date.now() / 1000))
      ) {
        res.status(503).json({ error: 'worker_observation_unavailable' });
        return;
      }
      const { merchantId } = derivedPooledMerchant(d.deploymentId, owner);
      const policy = view.policies.find((p) => p.merchantId === merchantId);
      const evaluation =
        policy?.revision === revision
          ? policy.evaluations.find(
              (e) => e.sourceChainId === d.routes[0]!.chainId,
            )
          : undefined;
      const fill = view.intents
        .filter(
          (i) =>
            i.terms.merchantId === merchantId &&
            i.terms.policyRevision === revision,
        )
        .at(-1);
      const [sourceDebit, destinationPayment] = fill
        ? await Promise.all(
            [true, false].map((source) =>
              paymentReceipt(
                d,
                journal,
                clients.get(
                  Number(
                    source
                      ? fill.terms.sourceChainId
                      : fill.terms.destinationChainId,
                  ),
                )!,
                fill,
                source,
              ),
            ),
          )
        : [null, null];
      const allocation = fill
        ? view.fees.find(
            (f) => f.matchId === fill.matchId && f.kind === 'allocated',
          )
        : null;
      const sweep = fill
        ? {
            state: fill.status,
            matchId: fill.matchId,
            decision: fill.decision,
            source: fill.source,
            destination: fill.destination,
            allocated: fill.allocated,
            recovery: fill.recovery,
            sourceDebit,
            destinationPayment,
            allocation: allocation?.observation ?? null,
          }
        : {
            state: 'waiting',
            reason:
              policy && policy.revision !== revision
                ? 'policy_revision_changed'
                : evaluation && 'reason' in evaluation
                  ? evaluation.reason
                  : evaluation
                    ? 'awaiting_operator'
                    : 'awaiting_observation',
          };
      let liquidity = null;
      if (typeof deposit === 'string' && isHash(deposit) && route) {
        const client = clients.get(route.chainId)!;
        const vault = { abi: pooledAbis.PoolVault, address: route.poolVault };
        const [state, record] = await Promise.all([
          client.readContract({
            ...vault,
            functionName: 'depositState',
            args: [deposit],
          }),
          client.readContract({
            ...vault,
            functionName: 'deposits',
            args: [deposit],
          }),
        ]);
        if (record[0] !== deposit || !isAddressEqual(record[1], owner))
          throw new Error('Deposit identity mismatch');
        const credit = journal
          .logs(d.coordinator.chainId, d.pool.shareRegister)
          .map((row) => ({
            row,
            ev: event(row, pooledAbis.PoolShareRegister, 'DepositAdmitted'),
          }))
          .find(
            ({ ev }) => ev?.id === deposit && isAddressEqual(ev.maker, owner),
          );
        liquidity = {
          depositId: deposit,
          chainId: route.chainId,
          state:
            ['unknown', 'queued', 'sealed', 'admitted', 'returned'][state] ??
            'unknown',
          creditedShares: credit?.ev?.units.toString() ?? null,
          creditTransaction: credit?.row.txHash ?? null,
        };
      }
      res.json({
        deploymentId: d.deploymentId,
        merchantId,
        revision,
        observedAt: view.timestamp,
        sweep,
        liquidity,
      });
    } catch {
      res.status(503).json({ error: 'worker_observation_unavailable' });
    }
  });
}

export async function agentJobStatus(plan: AgentPlan) {
  const setup = plan.preferencesPublished ? 'configured' : 'pending';
  const deposit = plan.request.deposit;
  const unresolved = deposit
    ? {
        depositId: plan.depositId,
        state: plan.depositId ? 'unknown' : 'not_queued',
        queueTransaction: plan.receipts.deposit ?? null,
      }
    : null;
  if (!plan.policyRevision || !plan.preferencesPublished)
    return { setup, sweep: { state: 'awaiting_setup' }, liquidity: unresolved };
  try {
    const base = process.env.POOLED_TREASURY_URL ?? 'http://127.0.0.1:3003';
    const url = new URL(
      '/treasury/agent/' + plan.request.owner + '/' + plan.policyRevision,
      base,
    );
    if (deposit && plan.depositId) {
      url.searchParams.set('deposit', plan.depositId);
      url.searchParams.set('chainId', String(deposit.chainId));
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Worker unavailable');
    const result = (await response.json()) as {
      deploymentId: Hex;
      merchantId: Hex;
      revision: string;
      observedAt: string;
      sweep: unknown;
      liquidity: Record<string, unknown> | null;
    };
    if (
      result.deploymentId !== plan.deploymentId ||
      result.merchantId !== plan.merchantId ||
      result.revision !== plan.policyRevision
    )
      throw new Error('Worker returned another deployment or mandate');
    return {
      setup,
      observedAt: result.observedAt,
      sweep: result.sweep,
      liquidity: result.liquidity
        ? {
            ...result.liquidity,
            queueTransaction: plan.receipts.deposit ?? null,
          }
        : unresolved,
    };
  } catch {
    return {
      setup,
      sweep: { state: 'unknown', reason: 'worker_observation_unavailable' },
      liquidity: unresolved,
    };
  }
}
