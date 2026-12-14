import { ArrowUpRight, BellRing, GitCommit, ShieldCheck } from 'lucide-react';
import type { PooledIntentView } from '@reactive402/shared/pooled';
import { isAddressEqual, type Hex } from 'viem';
import {
  chainName,
  eth,
  readInterval,
  requireRoute,
  usd,
  useAction,
  useRead,
  when,
} from './local.js';
import { coordinatorOperator, originLegs } from './intent-data.js';
import type { PoolContext } from './PoolPages.js';
import { SweepFlowGraph } from './SweepFlowGraph.js';
import { registeredMerchant } from './treasury-data.js';
import {
  ChainTag,
  Chip,
  Empty,
  Flow,
  Notice,
  Observation,
  PageHead,
  Panel,
  Receipt,
  Reference,
  TransactionRef,
  SignButton,
} from './ui.js';

const legStates = [
  'Awaiting origin decision',
  'Prepared',
  'Rejected',
  'Cancelled',
  'Claimable',
  'Paid',
] as const;
function phase(intent: PooledIntentView) {
  const labels: Record<string, string> = {
    PREPARING: 'Preparing',
    COMMITTED: 'Committed · awaiting delivery',
    FINALIZING: 'Paid · awaiting allocation',
    COMPLETED: 'Completed',
    CANCELLING: 'Cancelling',
    CANCELLED: 'Cancelled',
  };
  return labels[intent.status] ?? intent.status;
}

export function IntentPage(
  context: PoolContext & { id: Hex; operatorView: boolean },
) {
  const { deployment, view, wallet, id, operatorView } = context;
  const expected =
    wallet.account && isAddressEqual(wallet.account, deployment.operator);
  const capability = useRead(
    expected ? deployment.deploymentId : undefined,
    () => coordinatorOperator(deployment, wallet.account!).then(() => true),
    readInterval(deployment, 60_000),
  );
  const operator = capability.value === true && !capability.error;
  const intent = view?.intents.find((item) => item.matchId === id);
  const boundOwner =
    wallet.account &&
    registeredMerchant(deployment, wallet.account).merchantId ===
      intent?.terms.merchantId;
  const directRecipient =
    wallet.account &&
    intent &&
    isAddressEqual(wallet.account, intent.terms.destinationRecipient);
  const corrective =
    wallet.account &&
    intent?.terms.participantId ===
      deployment.correctiveParticipant.participantId &&
    isAddressEqual(wallet.account, deployment.correctiveParticipant.owner);
  return (
    <>
      <p className="p02-crumb">
        <a href={operatorView ? '/operator/v02' : '/treasury'}>
          {operatorView ? 'Operator console' : 'Merchant treasury'}
        </a>{' '}
        / Intent
      </p>
      <PageHead
        eyebrow={operatorView ? 'Settlement operations' : 'Treasury activity'}
        title="Settlement intent"
      >
        Match <Reference value={id} /> on the Base / Unichain pool.
      </PageHead>
      {capability.error && (
        <Notice alert>
          {capability.error}{' '}
          <button
            type="button"
            className="p02-text-button"
            onClick={capability.refresh}
          >
            Recheck operator capability
          </button>
        </Notice>
      )}
      {!intent ? (
        <Panel title="Intent unavailable">
          <Empty>
            {view
              ? 'This match has no indexed opening in the selected deployment.'
              : 'Waiting for the live treasury read.'}
          </Empty>
        </Panel>
      ) : !operator && !boundOwner && !directRecipient && !corrective ? (
        <Panel
          title={wallet.account ? 'Wallet access required' : 'Connect wallet'}
        >
          <p>
            Connect the intent’s merchant wallet, bound payout recipient or
            operator account.
          </p>
          {!wallet.account && (
            <button type="button" onClick={() => void wallet.connect()}>
              Connect wallet
            </button>
          )}
        </Panel>
      ) : (
        <IntentDetail
          {...context}
          intent={intent}
          operator={operator && operatorView}
        />
      )}
    </>
  );
}
function IntentDetail({
  deployment: d,
  wallet,
  intent,
  operator,
  view,
  refresh,
}: PoolContext & { intent: PooledIntentView; operator: boolean }) {
  const legs = useRead(
    `${d.deploymentId}:${intent.matchId}`,
    () => originLegs(d, intent),
    readInterval(d),
  );
  const action = useAction(
    d,
    wallet.account,
    'intent:' + intent.matchId,
    () => {
      refresh();
      legs.refresh();
    },
  );
  const { terms, matchId } = intent;
  const { account } = wallet;
  const coordId = d.coordinator.chainId;
  async function recovery(kind: 'redeliver' | 'requestStatus') {
    const label =
      kind === 'redeliver'
        ? 'Recorded decision redelivery requested'
        : 'Authenticated origin status requested';
    await action.run(label, coordId, async () => {
      if (!account || !operator)
        throw new Error('Connect the authorized operator.');
      const { coord, registry } = await coordinatorOperator(d, account);
      const status = await coord.readContract({
        ...registry,
        functionName: 'matchStatus',
        args: [matchId],
      });
      if (status[4] || (kind === 'redeliver' && status[0] === 0))
        throw new Error(
          'No recorded recovery is available for this match state.',
        );
      const { request } = await coord.simulateContract({
        ...registry,
        functionName: kind,
        args: [matchId],
        account,
      });
      return (await wallet.signer(coordId, account)).writeContract(request);
    });
  }
  async function claim(chainId: number) {
    await action.run('Bound payout retry', chainId, async () => {
      if (!account) throw new Error('Connect a payout wallet.');
      const { rpc, router } = await requireRoute(d, chainId);
      const [boundRouterOperator, leg] = await Promise.all([
        rpc.readContract({ ...router, functionName: 'operator' }),
        rpc.readContract({ ...router, functionName: 'legs', args: [matchId] }),
      ]);
      if (
        leg[3] !== 4 ||
        (!isAddressEqual(leg[1], account) &&
          (!operator ||
            !isAddressEqual(boundRouterOperator, account) ||
            !isAddressEqual(d.operator, account)))
      )
        throw new Error(
          'The wallet has no claim capability for this live payout.',
        );
      const { request } = await rpc.simulateContract({
        ...router,
        functionName: 'claim',
        args: [matchId],
        account,
      });
      return action.send(
        wallet,
        chainId,
        account,
        request,
        `Retry the committed ${usd(leg[2])} transfer to its recorded recipient.`,
      );
    });
  }
  return (
    <>
      <Panel title="Cross-chain settlement flow" icon={<GitCommit size={22} />}>
        <SweepFlowGraph
          intent={intent}
          coordinatorChainId={d.coordinator.chainId}
        />
      </Panel>
      <Panel title="Settlement terms" icon={<GitCommit size={22} />}>
        <Flow
          source={terms.sourceChainId}
          destination={terms.destinationChainId}
        >
          <Chip tone={intent.status === 'COMPLETED' ? 'ready' : 'neutral'}>
            {phase(intent)}
          </Chip>
        </Flow>
        <dl className="p02-summary p02-summary-wide">
          <div>
            <dt>Source gross</dt>
            <dd>{usd(terms.grossDebit)}</dd>
          </div>
          <div>
            <dt>Destination net</dt>
            <dd>{usd(terms.netCredit)}</dd>
          </div>
          <div>
            <dt>Operator fee</dt>
            <dd>
              {usd(terms.operatorFee)}{' '}
              <Reference value={terms.operatorRecipient} />
            </dd>
          </div>
          <div>
            <dt>Pool fee</dt>
            <dd>
              {usd(terms.poolFee)} <Reference value={terms.sourcePoolVault} />
            </dd>
          </div>
          <div>
            <dt>Payout recipient</dt>
            <dd>
              <Reference value={terms.destinationRecipient} />
            </dd>
          </div>
          <div>
            <dt>Quote expiry</dt>
            <dd>{when(terms.quoteExpiresAt)}</dd>
          </div>
          <div>
            <dt>Prepare deadline</dt>
            <dd>{when(terms.prepareDeadline)}</dd>
          </div>
          <div>
            <dt>Policy revision</dt>
            <dd>
              {terms.policyRevision === '0'
                ? 'Individually authorized'
                : terms.policyRevision}
            </dd>
          </div>
          <div>
            <dt>Coordinator decision</dt>
            <dd>
              {intent.decision === 'NONE'
                ? 'Awaiting preparation'
                : intent.decision}
            </dd>
          </div>
          <div>
            <dt>Latest coordinator observation</dt>
            <dd>
              <Observation value={intent.observation} />
            </dd>
          </div>
        </dl>
      </Panel>
      <Panel title="Origin chain receipts" icon={<ArrowUpRight size={21} />}>
        <p>
          Each receipt confirms its own chain action. Completion requires both
          paid receipts and source fee allocation.
        </p>
        {legs.error && (
          <Notice alert>
            Origin reads unavailable.{' '}
            <button
              type="button"
              className="p02-text-button"
              onClick={legs.refresh}
            >
              Retry origin reads
            </button>
          </Notice>
        )}
        <div className="p02-records">
          {legs.value?.map((leg, index) => (
            <article key={leg.chainId}>
              <header>
                <ChainTag id={leg.chainId} />
                <Chip
                  tone={
                    leg.state === 5
                      ? 'ready'
                      : leg.state === 4
                        ? 'alert'
                        : 'neutral'
                  }
                >
                  {legStates[leg.state]}
                </Chip>
              </header>
              <h3>{index === 0 ? 'Source debit' : 'Destination payout'}</h3>
              <p>
                Bound recipient{' '}
                <Reference
                  value={
                    leg.state
                      ? leg.recipient
                      : index === 0
                        ? terms.sourcePoolVault
                        : terms.destinationRecipient
                  }
                />
              </p>
              <p>
                Router <Reference value={leg.router} /> · checked at block{' '}
                {leg.checkedAt.toString()}
              </p>
              {leg.txHash ? (
                <p>
                  Origin receipt{' '}
                  <TransactionRef chain={leg.chainId} hash={leg.txHash} full />{' '}
                  · block {leg.blockNumber?.toString()}
                </p>
              ) : (
                <p>No matching origin receipt.</p>
              )}
              {index === 0 && leg.allocationHash && (
                <p>
                  Fee allocation{' '}
                  <TransactionRef
                    chain={leg.chainId}
                    hash={leg.allocationHash}
                    full
                  />
                </p>
              )}
              {leg.state === 4 &&
                account &&
                (operator || isAddressEqual(leg.recipient, account)) && (
                  <SignButton
                    wallet={wallet}
                    chain={leg.chainId}
                    disabled={action.busy || !!legs.error}
                    confirm={() => void claim(leg.chainId)}
                  >
                    Retry bound payout
                  </SignButton>
                )}
              {index === 0 && leg.allocationHash && (
                <p>
                  Fee allocation{' '}
                  <TransactionRef
                    chain={leg.chainId}
                    hash={leg.allocationHash}
                    full
                  />
                </p>
              )}
              {leg.state === 4 &&
                account &&
                !operator &&
                !isAddressEqual(leg.recipient, account) && (
                  <p>
                    The claim is bound to the recipient above. An authorized
                    operator can retry the transfer.
                  </p>
                )}
            </article>
          )) ?? <Empty>Reading settlement contracts…</Empty>}
        </div>
      </Panel>
      {operator && (
        <Panel title="Settlement recovery" icon={<BellRing size={22} />}>
          <p>
            Redelivery resends the recorded decision. Request authenticated
            status when a local action landed and its receipt is missing at the
            coordinator. A bound payout retry is available on the affected
            origin above.
          </p>
          {intent.status === 'COMPLETED' || intent.status === 'CANCELLED' ? (
            <Chip tone="ready">
              <ShieldCheck size={15} /> Terminal
            </Chip>
          ) : (
            <div className="p02-actions">
              {intent.decision !== 'NONE' && (
                <SignButton
                  wallet={wallet}
                  chain={coordId}
                  disabled={action.busy}
                  confirm={() => void recovery('redeliver')}
                >
                  Redeliver recorded decision
                </SignButton>
              )}
              <SignButton
                wallet={wallet}
                chain={coordId}
                disabled={action.busy}
                confirm={() => void recovery('requestStatus')}
              >
                Request authenticated status
              </SignButton>
            </div>
          )}
          {view && (
            <dl className="p02-summary">
              {view.feeReserves
                .filter(
                  (r) =>
                    r.chainId === coordId ||
                    r.chainId === Number(terms.sourceChainId) ||
                    r.chainId === Number(terms.destinationChainId),
                )
                .map((r) => (
                  <div key={r.chainId}>
                    <dt>
                      {chainName(r.chainId)} funding{' '}
                      <Reference value={r.target} />
                    </dt>
                    <dd>
                      {eth(r.reserve)} reserve · {eth(r.debt)} debt
                    </dd>
                  </div>
                ))}
            </dl>
          )}
          <a className="p02-inline-link" href="/operator/v02#native-funding">
            Inspect native funding
          </a>
        </Panel>
      )}
      <Receipt action={action} />
    </>
  );
}
