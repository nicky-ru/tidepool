import {
  pooledAbis,
  rpcLogRangeLimit,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import {
  decodeAbiParameters,
  erc20Abi,
  getAbiItem,
  isAddressEqual,
  isHash,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import type { AgentPlan } from './agent-actions.js';

const matchOpened = getAbiItem({
  abi: pooledAbis.PooledCoordinator,
  name: 'MatchOpened',
});
const evidenceEvent = getAbiItem({
  abi: pooledAbis.PooledRouter,
  name: 'Evidence',
});
const sourceAllocated = getAbiItem({
  abi: pooledAbis.PooledRouter,
  name: 'SourceAllocated',
});
const depositAdmitted = getAbiItem({
  abi: pooledAbis.PoolShareRegister,
  name: 'DepositAdmitted',
});

const decisions = ['none', 'commit', 'cancel'] as const;
const legStates = [
  'unknown',
  'prepared',
  'rejected',
  'cancelled',
  'committed_unpaid',
  'paid',
] as const;

async function paginatedLogs<T>(
  start: bigint,
  end: bigint,
  local: boolean,
  read: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
): Promise<T[]> {
  if (local) return read(start, end);
  const out: T[] = [];
  let pageSize = 1_000n;
  for (let next = start; next <= end;) {
    const to = next + pageSize - 1n < end ? next + pageSize - 1n : end;
    try {
      out.push(...(await read(next, to)));
    } catch (error) {
      const limit = rpcLogRangeLimit(error);
      if (limit === undefined || limit >= to - next + 1n) throw error;
      pageSize = limit;
      continue;
    }
    next = to + 1n;
  }
  return out;
}

function scanStart(
  startBlock: string,
  previewBlock: string | undefined,
  head: bigint,
  usePreview: boolean,
  local: boolean,
): bigint {
  const base = BigInt(startBlock);
  if (usePreview && previewBlock && /^\d+$/.test(previewBlock)) {
    const preview = BigInt(previewBlock);
    return preview > base ? preview : base;
  }
  if (!local && head > base + 10_000n) return head - 10_000n;
  return base;
}

async function paymentReceipt(
  d: PooledDeployment,
  rpc: PublicClient,
  route: PooledDeployment['routes'][number],
  matchId: Hex,
  from: Address,
  to: Address,
  amount: bigint,
  previewBlock: string | undefined,
  usePreview: boolean,
) {
  const head = await rpc.getBlockNumber();
  const local = d.release === 'local-v02-001';
  const logs = await paginatedLogs(
    scanStart(route.startBlock, previewBlock, head, usePreview, local),
    head,
    local,
    (fromBlock, toBlock) =>
      rpc.getLogs({
        address: route.router,
        event: evidenceEvent,
        fromBlock,
        toBlock,
        strict: true,
      }),
  );
  const legOutputs = getAbiItem({
    abi: pooledAbis.PooledRouter,
    name: 'legs',
  }).outputs;
  for (const row of logs) {
    const log = row.args;
    if (
      log.kind !== 1 ||
      log.deploymentId !== d.deploymentId ||
      log.subject !== matchId ||
      !isAddressEqual(log.token, route.token) ||
      !isAddressEqual(log.vault, from)
    )
      continue;
    const [vault, recipient, value, state] = decodeAbiParameters(
      legOutputs,
      log.data,
    );
    if (
      state !== 5 ||
      value !== amount ||
      !isAddressEqual(vault, from) ||
      !isAddressEqual(recipient, to)
    )
      continue;
    const receipt = await rpc.getTransactionReceipt({
      hash: row.transactionHash,
    });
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
        transactionHash: row.transactionHash,
        blockHash: row.blockHash,
        logIndex: transfer.logIndex,
        amount: amount.toString(),
        from,
        to,
      };
  }
  return null;
}

export async function agentJobStatus(
  plan: AgentPlan,
  d: PooledDeployment,
  clients: ReadonlyMap<number, PublicClient>,
) {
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
    const coordClient = clients.get(d.coordinator.chainId);
    if (!coordClient) throw new Error('Missing coordinator RPC');
    const block = await coordClient.getBlock();
    const local = d.release === 'local-v02-001';
    const isNewPolicy =
      Boolean(plan.receipts.policy) ||
      plan.policyRevision !== plan.expectedRevision;
    const coordStart = scanStart(
      d.coordinator.startBlock,
      plan.previewBlocks[String(d.coordinator.chainId)],
      block.number,
      isNewPolicy,
      local,
    );
    const openedLogs = await paginatedLogs(
      coordStart,
      block.number,
      local,
      (fromBlock, toBlock) =>
        coordClient.getLogs({
          address: d.coordinator.address,
          event: matchOpened,
          fromBlock,
          toBlock,
          strict: true,
        }),
    );
    const fill = openedLogs
      .filter(
        (l) =>
          l.args.terms.merchantId.toLowerCase() ===
            plan.merchantId.toLowerCase() &&
          l.args.terms.policyRevision.toString() === plan.policyRevision,
      )
      .at(-1);

    let sweep: Record<string, unknown>;
    if (fill) {
      const matchId = fill.args.matchId;
      const t = fill.args.terms;
      const [decisionIdx, srcIdx, dstIdx, allocated, terminal] =
        await coordClient.readContract({
          abi: pooledAbis.PooledCoordinator,
          address: d.coordinator.address,
          functionName: 'matchStatus',
          args: [matchId],
        });
      const srcRoute = d.routes.find(
        (r) => r.chainId === Number(t.sourceChainId),
      )!;
      const dstRoute = d.routes.find(
        (r) => r.chainId === Number(t.destinationChainId),
      )!;
      const srcClient = clients.get(srcRoute.chainId)!;
      const dstClient = clients.get(dstRoute.chainId)!;
      const [sourceDebit, destinationPayment, allocLogs] = await Promise.all([
        paymentReceipt(
          d,
          srcClient,
          srcRoute,
          matchId,
          t.sourceVault,
          t.sourcePoolVault,
          t.grossDebit,
          plan.previewBlocks[String(srcRoute.chainId)],
          isNewPolicy,
        ),
        paymentReceipt(
          d,
          dstClient,
          dstRoute,
          matchId,
          t.destinationPoolVault,
          t.destinationRecipient,
          t.netCredit,
          plan.previewBlocks[String(dstRoute.chainId)],
          isNewPolicy,
        ),
        allocated
          ? (async () => {
              const srcHead = await srcClient.getBlockNumber();
              return paginatedLogs(
                scanStart(
                  srcRoute.startBlock,
                  plan.previewBlocks[String(srcRoute.chainId)],
                  srcHead,
                  isNewPolicy,
                  local,
                ),
                srcHead,
                local,
                (fromBlock, toBlock) =>
                  srcClient.getLogs({
                    address: srcRoute.router,
                    event: sourceAllocated,
                    args: { matchId },
                    fromBlock,
                    toBlock,
                    strict: true,
                  }),
              );
            })()
          : Promise.resolve([]),
      ]);
      const allocLog = allocLogs.at(-1);
      const decision = decisions[decisionIdx] ?? 'none';
      const source = legStates[srcIdx] ?? 'unknown';
      const destination = legStates[dstIdx] ?? 'unknown';
      const state = terminal
        ? decision === 'commit'
          ? 'finalized'
          : 'cancelled'
        : decision === 'commit'
          ? 'committing'
          : decision === 'cancel'
            ? 'cancelling'
            : 'preparing';
      sweep = {
        state,
        matchId,
        decision,
        source,
        destination,
        allocated,
        recovery: null,
        sourceDebit,
        destinationPayment,
        allocation: allocLog
          ? {
              chainId: srcRoute.chainId,
              blockNumber: allocLog.blockNumber.toString(),
              blockHash: allocLog.blockHash,
              transactionHash: allocLog.transactionHash,
              logIndex: allocLog.logIndex,
            }
          : null,
      };
    } else {
      const currentRev = await coordClient.readContract({
        abi: pooledAbis.TreasuryMandates,
        address: d.coordinator.mandates,
        functionName: 'revision',
        args: [plan.merchantId],
      });
      sweep = {
        state: 'waiting',
        reason:
          currentRev.toString() !== plan.policyRevision
            ? 'policy_revision_changed'
            : 'awaiting_threshold',
      };
    }

    let liquidity: Record<string, unknown> | null = unresolved;
    if (deposit && plan.depositId && isHash(plan.depositId)) {
      const route = d.routes.find((r) => r.chainId === deposit.chainId);
      const client = route ? clients.get(route.chainId) : undefined;
      if (route && client) {
        const vault = { abi: pooledAbis.PoolVault, address: route.poolVault };
        const [state, record, admittedLogs] = await Promise.all([
          client.readContract({
            ...vault,
            functionName: 'depositState',
            args: [plan.depositId],
          }),
          client.readContract({
            ...vault,
            functionName: 'deposits',
            args: [plan.depositId],
          }),
          paginatedLogs(
            scanStart(
              d.coordinator.startBlock,
              plan.previewBlocks[String(d.coordinator.chainId)],
              block.number,
              Boolean(plan.receipts.deposit) || isNewPolicy,
              local,
            ),
            block.number,
            local,
            (fromBlock, toBlock) =>
              coordClient.getLogs({
                address: d.pool.shareRegister,
                event: depositAdmitted,
                fromBlock,
                toBlock,
                strict: true,
              }),
          ),
        ]);
        if (
          record[0] === plan.depositId &&
          isAddressEqual(record[1], plan.request.owner)
        ) {
          const credit = admittedLogs.find(
            (l) =>
              l.args.id === plan.depositId &&
              isAddressEqual(l.args.maker, plan.request.owner),
          );
          liquidity = {
            depositId: plan.depositId,
            chainId: route.chainId,
            state:
              ['unknown', 'queued', 'sealed', 'admitted', 'returned'][state] ??
              'unknown',
            creditedShares: credit?.args.units.toString() ?? null,
            creditTransaction: credit?.transactionHash ?? null,
            queueTransaction: plan.receipts.deposit ?? null,
          };
        }
      }
    }

    return {
      setup,
      observedAt: block.timestamp.toString(),
      sweep,
      liquidity,
    };
  } catch {
    return {
      setup,
      sweep: { state: 'unknown', reason: 'rpc_observation_unavailable' },
      liquidity: unresolved,
    };
  }
}
