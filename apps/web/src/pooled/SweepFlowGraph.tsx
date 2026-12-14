import { useEffect, useState } from 'react';
import { Activity, Pause, Play, RotateCcw } from 'lucide-react';
import type { PooledIntentView } from '@reactive402/shared/pooled';
import { chainName, short, usd } from './local.js';
import type { PoolContext } from './PoolPages.js';
import { ChainTag, Chip, PageHead, Panel, Select } from './ui.js';

type EdgeTone = 'done' | 'active' | 'pending' | 'alert';

interface FlowStage {
  label: string;
  clock: string;
  caption: string;
  prepare: EdgeTone;
  commit: EdgeTone;
  debit: EdgeTone;
  payout: EdgeTone;
  fees: EdgeTone;
  decisionLabel: string;
  sourceLegLabel: string;
  destLegLabel: string;
}

const TESTNET_REPLAY_INTENT: PooledIntentView = {
  matchId: '0x505b25274dcaef012406fb163e30db88b8afd8ac93cbbb784dae6369bb8c9545',
  terms: {
    deploymentId:
      '0x7a8ca220d89fb2ee78d2b5a682e1ed872efd4211fd757d460d4fa1152f54147e',
    coordinatorChainId: '5318007',
    coordinator: '0x0000000000000000000000000000000000000000',
    poolId:
      '0x0000000000000000000000000000000000000000000000000000000000000000',
    merchantId:
      '0x0000000000000000000000000000000000000000000000000000000000000000',
    participantId:
      '0x0000000000000000000000000000000000000000000000000000000000000000',
    authorizationKind: 1,
    authorizationDigest:
      '0x0000000000000000000000000000000000000000000000000000000000000000',
    intentNonce: '1',
    policyRevision: '1',
    sourceChainId: '84532',
    sourceRouter: '0x0000000000000000000000000000000000000000',
    sourceToken: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    sourceVault: '0x1111111111111111111111111111111111111111',
    sourcePoolVault: '0x2222222222222222222222222222222222222222',
    sourceOperatingFloor: '0',
    destinationChainId: '1301',
    destinationRouter: '0x0000000000000000000000000000000000000000',
    destinationToken: '0x31d0220469e10c4E71834a79b1f276d740d3768F',
    destinationPoolVault: '0x3333333333333333333333333333333333333333',
    destinationRecipient: '0x4444444444444444444444444444444444444444',
    operatorRecipient: '0x5555555555555555555555555555555555555555',
    grossDebit: '10000',
    netCredit: '9970',
    operatorFee: '10',
    poolFee: '20',
    quoteExpiresAt: '0',
    prepareDeadline: '0',
  },
  decision: 'COMMIT',
  status: 'COMPLETED',
  source: 'PAID',
  destination: 'PAID',
  allocated: true,
  observation: {
    chainId: 5318007,
    blockNumber: '9226409',
    blockHash:
      '0x0000000000000000000000000000000000000000000000000000000000000000',
    txHash:
      '0x332d8cce5ed0b6430dbb062db07f7535623201d7ff135525e94413a4aa19f222',
    logIndex: 0,
    timestamp: '1795619802',
  },
  recovery: null,
};

const REPLAY_STAGES: FlowStage[] = [
  {
    label: '1. Prepare',
    clock: '15:16:37 UTC',
    caption:
      'PooledCoordinator opens match and reserves 0.01 USDC on Base and 0.00997 USDC on Unichain.',
    prepare: 'active',
    commit: 'pending',
    debit: 'pending',
    payout: 'pending',
    fees: 'pending',
    decisionLabel: 'PREPARING',
    sourceLegLabel: 'PREPARED',
    destLegLabel: 'PREPARED',
  },
  {
    label: '2. Commit',
    clock: '15:16:39 UTC',
    caption:
      'Both PREPARED receipts arrive on Reactive Lasna; coordinator records irrevocable Decision.COMMIT.',
    prepare: 'done',
    commit: 'active',
    debit: 'active',
    payout: 'active',
    fees: 'pending',
    decisionLabel: 'COMMIT',
    sourceLegLabel: 'COMMITTED_UNPAID',
    destLegLabel: 'COMMITTED_UNPAID',
  },
  {
    label: '3. Source debit',
    clock: '15:16:41 UTC',
    caption:
      'Base PooledRouter debits 0.01 USDC from the merchant vault into Base PoolVault.',
    prepare: 'done',
    commit: 'done',
    debit: 'done',
    payout: 'active',
    fees: 'pending',
    decisionLabel: 'COMMIT',
    sourceLegLabel: 'PAID',
    destLegLabel: 'COMMITTED_UNPAID',
  },
  {
    label: '4. Dest payout',
    clock: '15:16:42 UTC',
    caption:
      'Unichain PoolVault sends 0.00997 spendable USDC directly to the agent / merchant wallet.',
    prepare: 'done',
    commit: 'done',
    debit: 'done',
    payout: 'done',
    fees: 'active',
    decisionLabel: 'COMMIT',
    sourceLegLabel: 'PAID',
    destLegLabel: 'PAID',
  },
  {
    label: '5. Fee split',
    clock: '15:16:42 UTC',
    caption:
      'Base allocates 0.00001 USDC to operator and 0.00002 USDC to LP pool; Lasna finalizes match.',
    prepare: 'done',
    commit: 'done',
    debit: 'done',
    payout: 'done',
    fees: 'done',
    decisionLabel: 'COMPLETED',
    sourceLegLabel: 'PAID',
    destLegLabel: 'PAID',
  },
];

function stageFromIntent(intent: PooledIntentView): FlowStage {
  if (intent.decision === 'CANCEL' || intent.status === 'CANCELLED') {
    return {
      label: 'Cancelled',
      clock: 'Terminal',
      caption: 'Match cancelled before commit; reserved balances released.',
      prepare: 'alert',
      commit: 'alert',
      debit: 'pending',
      payout: 'pending',
      fees: 'pending',
      decisionLabel: intent.decision,
      sourceLegLabel: intent.source,
      destLegLabel: intent.destination,
    };
  }
  const sourcePaid = intent.source === 'PAID';
  const destPaid = intent.destination === 'PAID';
  const committed = intent.decision === 'COMMIT';
  const completed = intent.status === 'COMPLETED' && intent.allocated;
  return {
    label: completed
      ? 'Completed'
      : destPaid && sourcePaid
        ? 'Allocating fees'
        : committed
          ? 'Settling legs'
          : 'Preparing',
    clock: completed ? 'Finalized' : 'In progress',
    caption: completed
      ? 'Both origin transfers and source fee allocation confirmed on Lasna.'
      : committed
        ? 'Irrevocable COMMIT recorded; awaiting origin transfers and allocation.'
        : 'Collecting PREPARED evidence from source and destination routers.',
    prepare: committed ? 'done' : 'active',
    commit: committed
      ? sourcePaid && destPaid
        ? 'done'
        : 'active'
      : 'pending',
    debit: sourcePaid ? 'done' : committed ? 'active' : 'pending',
    payout: destPaid ? 'done' : committed ? 'active' : 'pending',
    fees: intent.allocated
      ? 'done'
      : sourcePaid && destPaid
        ? 'active'
        : 'pending',
    decisionLabel: completed ? 'COMPLETED' : intent.decision,
    sourceLegLabel: intent.source,
    destLegLabel: intent.destination,
  };
}

export function SweepFlowGraph({
  intent,
  coordinatorChainId,
  stageOverride,
}: {
  intent: PooledIntentView;
  coordinatorChainId: number;
  stageOverride?: FlowStage | undefined;
}) {
  const stage = stageOverride ?? stageFromIntent(intent);
  const { terms } = intent;
  const sourceName = chainName(terms.sourceChainId);
  const destName = chainName(terms.destinationChainId);
  const coordName = chainName(coordinatorChainId);
  const totalFee = (
    BigInt(terms.operatorFee) + BigInt(terms.poolFee)
  ).toString();

  const steps: Array<{ name: string; tone: EdgeTone }> = [
    { name: '1. Prepare', tone: stage.prepare },
    { name: '2. Commit', tone: stage.commit },
    { name: '3. Source debit', tone: stage.debit },
    { name: '4. Dest payout', tone: stage.payout },
    { name: '5. Fee split', tone: stage.fees },
  ];

  return (
    <div className="p02-flow-graph">
      <div className="p02-flow-strip" aria-label="Settlement milestones">
        {steps.map((step) => (
          <span key={step.name} className="p02-flow-step" data-tone={step.tone}>
            <i aria-hidden="true" />
            {step.name}
          </span>
        ))}
        <span className="p02-flow-clock">{stage.clock}</span>
      </div>

      <svg
        className="p02-flow-svg"
        viewBox="0 0 860 310"
        role="img"
        aria-label={`Cross-chain Sweep flow from ${sourceName} through ${coordName} to ${destName}: ${stage.caption}`}
      >
        <defs>
          <marker
            id="p02-arrow-done"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 9 5 L 0 9 z" fill="#195781" />
          </marker>
          <marker
            id="p02-arrow-active"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 9 5 L 0 9 z" fill="#286fc0" />
          </marker>
          <marker
            id="p02-arrow-pending"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 9 5 L 0 9 z" fill="#9fb4c7" />
          </marker>
          <marker
            id="p02-arrow-alert"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 9 5 L 0 9 z" fill="#a22c29" />
          </marker>
        </defs>

        {/* Chain columns */}
        <rect
          x="16"
          y="14"
          width="244"
          height="282"
          rx="12"
          className="p02-svg-lane"
        />
        <rect
          x="308"
          y="14"
          width="244"
          height="282"
          rx="12"
          className="p02-svg-lane p02-svg-lane-coord"
        />
        <rect
          x="600"
          y="14"
          width="244"
          height="282"
          rx="12"
          className="p02-svg-lane"
        />

        <text x="34" y="40" className="p02-svg-chain">
          {sourceName} · Source
        </text>
        <text x="326" y="40" className="p02-svg-chain p02-svg-chain-coord">
          {coordName} · Reactive
        </text>
        <text x="618" y="40" className="p02-svg-chain">
          {destName} · Destination
        </text>

        {/* Cross-chain control & value paths */}
        <path
          d="M 244 96 C 276 96, 290 112, 324 112"
          className="p02-svg-edge"
          data-tone={stage.prepare}
          markerEnd={`url(#p02-arrow-${stage.prepare})`}
        />
        <text x="284" y="88" textAnchor="middle" className="p02-svg-edge-label">
          Evidence
        </text>

        <path
          d="M 324 146 C 288 146, 278 214, 244 214"
          className="p02-svg-edge"
          data-tone={stage.commit}
          markerEnd={`url(#p02-arrow-${stage.commit})`}
        />

        <path
          d="M 536 146 C 570 146, 582 214, 616 214"
          className="p02-svg-edge"
          data-tone={stage.commit}
          markerEnd={`url(#p02-arrow-${stage.commit})`}
        />

        {/* Source Merchant Vault -> Source PoolVault */}
        <path
          d="M 138 134 L 138 176"
          className="p02-svg-edge"
          data-tone={stage.debit}
          markerEnd={`url(#p02-arrow-${stage.debit})`}
        />
        <text x="148" y="160" className="p02-svg-edge-label">
          {usd(terms.grossDebit)}
        </text>

        {/* Destination PoolVault -> Destination Wallet */}
        <path
          d="M 722 178 L 722 136"
          className="p02-svg-edge"
          data-tone={stage.payout}
          markerEnd={`url(#p02-arrow-${stage.payout})`}
        />
        <text x="732" y="162" className="p02-svg-edge-label">
          {usd(terms.netCredit)}
        </text>

        {/* Destination Evidence back to Coordinator */}
        <path
          d="M 616 96 C 584 96, 570 112, 536 112"
          className="p02-svg-edge"
          data-tone={stage.payout}
          markerEnd={`url(#p02-arrow-${stage.payout})`}
        />
        <text x="576" y="88" textAnchor="middle" className="p02-svg-edge-label">
          Payout ack
        </text>

        {/* Source Vault Node */}
        <rect
          x="32"
          y="60"
          width="212"
          height="74"
          rx="9"
          className="p02-svg-node"
        />
        <text x="46" y="84" className="p02-svg-title">
          Merchant / Agent Vault
        </text>
        <text x="46" y="104" className="p02-svg-sub">
          {short(terms.sourceVault)}
        </text>
        <text x="46" y="122" className="p02-svg-meta">
          Leg: {stage.sourceLegLabel}
        </text>

        {/* Source PoolVault Node */}
        <rect
          x="32"
          y="178"
          width="212"
          height="84"
          rx="9"
          className="p02-svg-node"
        />
        <text x="46" y="202" className="p02-svg-title">
          Source PoolVault
        </text>
        <text x="46" y="222" className="p02-svg-sub">
          {short(terms.sourcePoolVault)}
        </text>
        <text x="46" y="242" className="p02-svg-meta">
          Fees: {usd(totalFee)} ({usd(terms.operatorFee)} op ·{' '}
          {usd(terms.poolFee)} LP)
        </text>

        {/* Coordinator Node */}
        <rect
          x="324"
          y="66"
          width="212"
          height="122"
          rx="9"
          className="p02-svg-node p02-svg-node-coord"
        />
        <text x="338" y="92" className="p02-svg-title p02-svg-title-coord">
          PooledCoordinator
        </text>
        <text x="338" y="114" className="p02-svg-sub p02-svg-sub-coord">
          Match {short(intent.matchId)}
        </text>
        <text x="338" y="136" className="p02-svg-sub p02-svg-sub-coord">
          Mandate rev {terms.policyRevision}
        </text>
        <rect
          x="338"
          y="150"
          width="184"
          height="24"
          rx="6"
          className="p02-svg-badge"
        />
        <text
          x="430"
          y="166"
          textAnchor="middle"
          className="p02-svg-badge-text"
        >
          {stage.decisionLabel}
        </text>

        {/* Coordinator summary footer */}
        <rect
          x="324"
          y="206"
          width="212"
          height="56"
          rx="9"
          className="p02-svg-node"
        />
        <text x="338" y="229" className="p02-svg-title">
          TreasuryMandates
        </text>
        <text x="338" y="248" className="p02-svg-meta">
          Reactive callbacks · Irrevocable commit
        </text>

        {/* Destination Wallet Node */}
        <rect
          x="616"
          y="60"
          width="212"
          height="74"
          rx="9"
          className="p02-svg-node"
        />
        <text x="630" y="84" className="p02-svg-title">
          Agent / Merchant Wallet
        </text>
        <text x="630" y="104" className="p02-svg-sub">
          {short(terms.destinationRecipient)}
        </text>
        <text x="630" y="122" className="p02-svg-meta">
          Receives spendable {usd(terms.netCredit)}
        </text>

        {/* Destination PoolVault Node */}
        <rect
          x="616"
          y="178"
          width="212"
          height="84"
          rx="9"
          className="p02-svg-node"
        />
        <text x="630" y="202" className="p02-svg-title">
          Destination PoolVault
        </text>
        <text x="630" y="222" className="p02-svg-sub">
          {short(terms.destinationPoolVault)}
        </text>
        <text x="630" y="242" className="p02-svg-meta">
          Leg: {stage.destLegLabel}
        </text>
      </svg>

      <p className="p02-flow-caption">{stage.caption}</p>
    </div>
  );
}

export function SweepFlowPage({ deployment, view }: PoolContext) {
  const intents = view?.intents ?? [];
  const [selected, setSelected] = useState<string>('replay');
  const [step, setStep] = useState(4);
  const [playing, setPlaying] = useState(true);

  const liveIntent = intents.find((item) => item.matchId === selected);
  const activeIntent = liveIntent ?? TESTNET_REPLAY_INTENT;
  const replayMode = !liveIntent;

  useEffect(() => {
    if (!replayMode || !playing) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        setStep((current) => (current + 1) % REPLAY_STAGES.length);
      }
    }, 1800);
    return () => window.clearInterval(timer);
  }, [replayMode, playing]);

  return (
    <>
      <PageHead
        eyebrow="Reactive coordination"
        title="Cross-chain Sweep flow"
        action={
          <div className="p02-flow-controls">
            {intents.length > 0 && (
              <Select
                aria-label="Select settlement intent"
                value={liveIntent ? liveIntent.matchId : 'replay'}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setPlaying(false);
                }}
              >
                <option value="replay">Testnet 5s Sweep replay</option>
                {intents.map((item) => (
                  <option key={item.matchId} value={item.matchId}>
                    Live match {short(item.matchId)} ({item.status})
                  </option>
                ))}
              </Select>
            )}
            {replayMode && (
              <>
                <button
                  type="button"
                  className="p02-secondary"
                  onClick={() => setPlaying((value) => !value)}
                >
                  {playing ? (
                    <>
                      <Pause size={15} aria-hidden="true" /> Pause
                    </>
                  ) : (
                    <>
                      <Play size={15} aria-hidden="true" /> Auto-play
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="p02-secondary"
                  onClick={() => {
                    setPlaying(false);
                    setStep(0);
                  }}
                >
                  <RotateCcw size={15} aria-hidden="true" /> Restart
                </button>
              </>
            )}
          </div>
        }
      >
        Live and replayed three-chain settlement across{' '}
        <ChainTag id={Number(activeIntent.terms.sourceChainId)} />{' '}
        <ChainTag id={deployment.coordinator.chainId} /> and{' '}
        <ChainTag id={Number(activeIntent.terms.destinationChainId)} />.
      </PageHead>

      <Panel
        title={
          liveIntent
            ? `Live match ${short(liveIntent.matchId)}`
            : 'Public testnet proof · pooled-testnet-002 (5-second Sweep)'
        }
        icon={<Activity size={21} />}
      >
        {replayMode && (
          <div
            className="p02-flow-stepper"
            role="group"
            aria-label="Replay stage controls"
          >
            {REPLAY_STAGES.map((item, index) => (
              <button
                key={item.label}
                type="button"
                className={
                  index === step ? 'p02-button' : 'p02-secondary p02-step-btn'
                }
                onClick={() => {
                  setPlaying(false);
                  setStep(index);
                }}
              >
                {item.label}
              </button>
            ))}
            <Chip
              tone={step === REPLAY_STAGES.length - 1 ? 'ready' : 'neutral'}
            >
              {REPLAY_STAGES[step]!.clock}
            </Chip>
          </div>
        )}
        <SweepFlowGraph
          intent={activeIntent}
          coordinatorChainId={deployment.coordinator.chainId}
          stageOverride={replayMode ? REPLAY_STAGES[step] : undefined}
        />
      </Panel>
    </>
  );
}
