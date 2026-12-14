import { useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CircleDollarSign,
  Gauge,
  Layers3,
  Radio,
  ShieldCheck,
} from 'lucide-react';
import { isAddressEqual, parseEther, type Address } from 'viem';
import {
  pooledAbis,
  type PooledFundingView,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import {
  chainName,
  eth,
  fresh,
  readInterval,
  requireRoute,
  usd,
  useAction,
  useRead,
  when,
} from './local.js';
import { coordinatorOperator, readPause } from './intent-data.js';
import { poolTerms, shareRegister } from './pool-data.js';
import type { PoolContext } from './PoolPages.js';
import { blockedReason } from './treasury-data.js';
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
  Select,
  SignButton,
} from './ui.js';

export function Operator(context: PoolContext) {
  const { deployment: d, wallet } = context;
  const { account } = wallet;
  const authorized = account && isAddressEqual(account, d.operator);
  const capability = useRead(
    authorized ? `${d.deploymentId}:${account}` : undefined,
    () => coordinatorOperator(d, account!).then(() => true),
    readInterval(d, 60_000),
  );
  return (
    <>
      <PageHead eyebrow="Operator workspace" title="Operator console">
        Diagnose settlement incidents, replenish native reserves and review pool
        health.
      </PageHead>
      {!authorized ? (
        <Panel title="Operator access" icon={<ShieldCheck size={21} />}>
          <p>
            {account
              ? 'The connected wallet has no operator capability for this deployment.'
              : 'Connect the operator wallet registered for the selected deployment.'}
          </p>
          {!account && (
            <button type="button" onClick={() => void wallet.connect()}>
              Connect wallet
            </button>
          )}
        </Panel>
      ) : capability.error ? (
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
      ) : capability.value ? (
        <Console {...context} account={account} />
      ) : (
        <Notice>Verifying operator capability…</Notice>
      )}
    </>
  );
}

function Console(context: PoolContext & { account: Address }) {
  const { deployment: d, view, viewError, refresh, wallet, account } = context;
  const pause = useRead(d.deploymentId, () => readPause(d), readInterval(d));
  const pool = useRead(d.deploymentId, () => poolTerms(d), readInterval(d));
  const action = useAction(d, account, 'operator', () => {
    refresh();
    pause.refresh();
    pool.refresh();
  });
  const [reservedTarget, setReservedTarget] = useState<PooledFundingView>();
  const [topUp, setTopUp] = useState('');
  const [pauseReview, setPauseReview] = useState<boolean>();
  const [snapshotChain, setSnapshotChain] = useState(d.routes[0]!.chainId);
  const coordId = d.coordinator.chainId;
  const nativeUnit = (chainId: number) =>
    d.release !== 'local-v02-001' && chainId === coordId ? 'lREACT' : 'ETH';
  const reserves = view?.feeReserves ?? [];
  const committed =
    view?.intents.filter(
      (i) => i.decision === 'COMMIT' && i.status !== 'COMPLETED',
    ) ?? [];
  const active =
    view?.intents.filter(
      (i) => !['COMPLETED', 'CANCELLED'].includes(i.status),
    ) ?? [];
  const funding = reserves.filter(
    (r) =>
      BigInt(r.debt) > 0n ||
      BigInt(r.reserve) < BigInt(view?.quoteInputs.minimumNativeReserve ?? 0),
  );
  const deficits = view?.inventory.filter((r) => BigInt(r.deficit) > 0n) ?? [];
  const observed = view && fresh(view, viewError);
  const routeForSnapshot = d.routes.find(
    (route) => route.chainId === snapshotChain,
  )!;
  const snapshotId = BigInt(snapshotChain);

  async function reserveWrite(
    kind: 'fundReserve' | 'coverDebt',
    target: PooledFundingView,
  ) {
    await action.run(
      kind === 'fundReserve'
        ? 'Native reserve top-up'
        : 'Provider debt coverage',
      target.chainId,
      async () => {
        const value = kind === 'fundReserve' ? parseEther(topUp) : 0n;
        if (
          kind === 'fundReserve' &&
          (!/^(0|[1-9]\d*)(\.\d{1,18})?$/.test(topUp) || value <= 0n)
        )
          throw new Error('Enter a positive native amount.');
        const effect =
          kind === 'fundReserve'
            ? `Deposit ${eth(value, nativeUnit(target.chainId))} into the Omni reserve for ${target.target}.`
            : `Use the contract’s native balance to cover provider debt for ${target.target}.`;
        if (target.chainId === coordId) {
          const { coord, registry } = await coordinatorOperator(d, account);
          if (!isAddressEqual(d.coordinator.system, target.provider))
            throw new Error('Coordinator funding provider changed.');
          const isAutomator =
            d.coordinator.automator !== undefined &&
            isAddressEqual(d.coordinator.automator, target.target);
          if (isAutomator) {
            const automator = {
              abi: pooledAbis.SweepAutomator,
              address: d.coordinator.automator!,
            } as const;
            const [
              boundAutomator,
              automatorCoord,
              automatorOperator,
              provider,
            ] = await Promise.all([
              coord.readContract({ ...registry, functionName: 'automator' }),
              coord.readContract({
                ...automator,
                functionName: 'coordinator',
              }),
              coord.readContract({
                ...automator,
                functionName: 'operator',
              }),
              coord.readContract({
                ...automator,
                functionName: '_SERVICE_PROVIDER',
              }),
            ]);
            if (
              !isAddressEqual(boundAutomator, automator.address) ||
              !isAddressEqual(automatorCoord, registry.address) ||
              !isAddressEqual(automatorOperator, account) ||
              !isAddressEqual(provider, d.coordinator.system)
            )
              throw new Error(
                'Automator funding capability or provider changed.',
              );
            const { request } =
              kind === 'coverDebt'
                ? await coord.simulateContract({
                    ...automator,
                    functionName: 'coverDebt',
                    account,
                  })
                : await coord.simulateContract({
                    ...automator,
                    functionName: 'fundReserve',
                    value,
                    account,
                  });
            return action.send(wallet, coordId, account, request, effect);
          }
          if (!isAddressEqual(registry.address, target.target))
            throw new Error('Coordinator funding provider changed.');
          const { request } =
            kind === 'coverDebt'
              ? await coord.simulateContract({
                  ...registry,
                  functionName: 'coverDebt',
                  account,
                })
              : await coord.simulateContract({
                  ...registry,
                  functionName: 'fundReserve',
                  value,
                  account,
                });
          return action.send(wallet, coordId, account, request, effect);
        }
        const { rpc, router, route } = await requireRoute(d, target.chainId);
        const operator = await rpc.readContract({
          ...router,
          functionName: 'operator',
        });
        if (
          !isAddressEqual(operator, account) ||
          !isAddressEqual(account, d.operator) ||
          !isAddressEqual(router.address, target.target) ||
          !isAddressEqual(route.callbackProxy, target.provider)
        )
          throw new Error('Router funding capability or provider changed.');
        if (kind === 'coverDebt') {
          const { request } = await rpc.simulateContract({
            ...router,
            functionName: kind,
            account,
          });
          return action.send(wallet, target.chainId, account, request, effect);
        }
        const { request } = await rpc.simulateContract({
          ...router,
          functionName: kind,
          value,
          account,
        });
        return action.send(wallet, target.chainId, account, request, effect);
      },
    );
  }
  async function setPaused(value: boolean) {
    await action.run(
      value ? 'Pool pause' : 'Pool resume',
      coordId,
      async () => {
        const { coord, registry } = await coordinatorOperator(d, account);
        const paused = await coord.readContract({
          ...registry,
          functionName: 'paused',
          args: [d.pool.poolId],
        });
        if (paused === value)
          throw new Error(
            'Pause state changed. Refresh before taking another action.',
          );
        const { request } = await coord.simulateContract({
          ...registry,
          functionName: 'setPaused',
          args: [d.pool.poolId, value],
          account,
        });
        const hash = await (
          await wallet.signer(coordId, account)
        ).writeContract(request);
        setPauseReview(undefined);
        return hash;
      },
    );
  }
  async function epoch(
    functionName: 'closeEpoch' | 'retryEpoch' | 'priceEpoch',
  ) {
    const label = {
      closeEpoch: 'Share epoch closure',
      retryEpoch: 'Epoch delivery retried',
      priceEpoch: 'Share epoch pricing',
    }[functionName];
    const effect = {
      closeEpoch:
        'Close the share epoch and request deposit snapshots on both chains.',
      retryEpoch: 'Request delivery of the current epoch step again.',
      priceEpoch:
        'Price the closed epoch and send share allocations to both chains.',
    }[functionName];
    await action.run(label, coordId, async () => {
      const { coord } = await coordinatorOperator(d, account);
      const { request } = await coord.simulateContract({
        ...shareRegister(d),
        functionName,
        account,
      });
      return action.send(wallet, coordId, account, request, effect);
    });
  }
  async function reconcile() {
    await action.run(
      'Authenticated inventory reconciliation requested',
      coordId,
      async () => {
        const { coord, registry } = await coordinatorOperator(d, account);
        const registered = await coord.readContract({
          ...registry,
          functionName: 'poolVaults',
          args: [d.pool.poolId, snapshotId],
        });
        if (!isAddressEqual(registered, routeForSnapshot.poolVault))
          throw new Error('Pool vault binding changed.');
        const { request } = await coord.simulateContract({
          ...registry,
          functionName: 'reconcile',
          args: [snapshotId, registered],
          account,
        });
        return (await wallet.signer(coordId, account)).writeContract(request);
      },
    );
  }

  return (
    <>
      <Panel
        title="Settlement incidents"
        icon={<AlertCircle size={22} />}
        id="incidents"
      >
        <p>
          Committed payouts appear first, followed by solvency, reserve and
          control issues.
        </p>
        {!observed && (
          <Notice alert>
            Current incident coverage is unavailable.{' '}
            {view
              ? 'The last observed records are retained below.'
              : 'Retry the treasury service read.'}
          </Notice>
        )}
        <div className="p02-incidents">
          {committed.map((i) => (
            <article key={i.matchId} className="p02-incident" data-tone="alert">
              <header>
                <Chip tone="alert">Committed</Chip>
                <h3>
                  {i.recovery === 'local_transfer'
                    ? 'Bound transfer needs attention'
                    : i.recovery === 'missing_receipt'
                      ? 'Settlement receipt missing'
                      : 'Committed settlement awaiting delivery'}
                </h3>
              </header>
              <Flow
                source={i.terms.sourceChainId}
                destination={i.terms.destinationChainId}
              />
              <p>
                {usd(i.terms.netCredit)} destination payout · coordinator
                decision {i.decision}
              </p>
              <p>
                Base / Unichain pool <Reference value={d.pool.poolId} /> ·
                Router{' '}
                <Reference
                  value={
                    i.destination === 'PAID'
                      ? i.terms.sourceRouter
                      : i.terms.destinationRouter
                  }
                />
              </p>
              <Observation value={i.observation} />
              <a
                className="p02-inline-link"
                href={`/operator/v02/intents/${i.matchId}`}
              >
                Inspect intent <ArrowRight size={16} />
              </a>
            </article>
          ))}
          {deficits.map((i) => (
            <article className="p02-incident" data-tone="alert" key={i.chainId}>
              <header>
                <Chip tone="alert">Pool deficit</Chip>
                <h3>{chainName(i.chainId)} pool vault</h3>
              </header>
              <p>
                {usd(i.deficit)} short · Vault <Reference value={i.vault} />
              </p>
              <Observation value={i.inventoryRead} />
              <a className="p02-inline-link" href={`/pools/${d.pool.poolId}`}>
                Inspect pool
              </a>
            </article>
          ))}
          {funding.map((r) => (
            <article className="p02-incident" key={r.chainId}>
              <header>
                <Chip tone="warn">Funding risk</Chip>
                <h3>
                  {chainName(r.chainId)}{' '}
                  {r.chainId === coordId ? 'coordinator' : 'callback provider'}
                </h3>
              </header>
              <p>
                {eth(r.reserve)} reserve · {eth(r.debt)} debt · target{' '}
                <Reference value={r.target} />
              </p>
              <Observation value={r.observation} />
              <a href={`#funding-${r.chainId}`} className="p02-inline-link">
                Inspect affected chain <ArrowRight size={16} />
              </a>
            </article>
          ))}
          {active
            .filter((i) => i.decision !== 'COMMIT')
            .map((i) => (
              <article className="p02-incident" key={i.matchId}>
                <header>
                  <Chip>{i.status.toLowerCase()}</Chip>
                  <h3>Preparation or cancellation in progress</h3>
                </header>
                <Flow
                  source={i.terms.sourceChainId}
                  destination={i.terms.destinationChainId}
                />
                <Observation value={i.observation} />
                <a
                  href={`/operator/v02/intents/${i.matchId}`}
                  className="p02-inline-link"
                >
                  Inspect intent <ArrowRight size={16} />
                </a>
              </article>
            ))}
          {!committed.length &&
            !funding.length &&
            !deficits.length &&
            !active.length &&
            observed && (
              <Empty>
                No blocked settlements or reserve breaches are visible in the
                current read.
              </Empty>
            )}
        </div>
      </Panel>
      <div className="p02-two-col">
        <Panel title="Pool utilization" icon={<Gauge size={21} />}>
          <p>
            Directional totals cover completed fills in the indexed deployment
            history.
          </p>
          {view ? (
            <Directions view={view} chains={d.routes.map((r) => r.chainId)} />
          ) : (
            <Empty>Utilization unavailable.</Empty>
          )}
          {view?.availability && (
            <Notice>{blockedReason(view.availability)}</Notice>
          )}
        </Panel>
        <Panel
          title="Fee income and actual spend"
          icon={<CircleDollarSign size={21} />}
        >
          {view ? (
            <Economics view={view} />
          ) : (
            <Empty>Fee and spend history unavailable.</Empty>
          )}
        </Panel>
      </div>
      <Panel
        title="Native funding"
        icon={<Radio size={21} />}
        id="native-funding"
      >
        <p>
          Facilitator sponsorship, coordinator reserves and origin callback
          reserves fund separate parts of the protocol.
        </p>
        <div className="p02-funding-grid">
          {reserves.map((r) => (
            <article
              id={
                d.coordinator.automator &&
                isAddressEqual(r.target, d.coordinator.automator)
                  ? 'funding-automator'
                  : `funding-${r.chainId}`
              }
              key={`${r.chainId}-${r.target}`}
            >
              <header>
                <ChainTag id={r.chainId} />
                <Chip tone={funding.includes(r) ? 'warn' : 'ready'}>
                  {d.coordinator.automator &&
                  isAddressEqual(r.target, d.coordinator.automator)
                    ? 'Automator'
                    : r.chainId === coordId
                      ? 'Coordinator'
                      : 'Callback provider'}
                </Chip>
              </header>
              <dl className="p02-summary">
                <div>
                  <dt>Provider</dt>
                  <dd>
                    <Reference value={r.provider} />
                  </dd>
                </div>
                <div>
                  <dt>Funded contract</dt>
                  <dd>
                    <Reference value={r.target} />
                  </dd>
                </div>
                <div>
                  <dt>Contract balance</dt>
                  <dd>{eth(r.nativeBalance, nativeUnit(r.chainId))}</dd>
                </div>
                <div>
                  <dt>Reserve</dt>
                  <dd>{eth(r.reserve, nativeUnit(r.chainId))}</dd>
                </div>
                <div>
                  <dt>Debt</dt>
                  <dd>{eth(r.debt, nativeUnit(r.chainId))}</dd>
                </div>
              </dl>
              <Observation value={r.observation} />
              <p>Per-reserve runway requires attributable spend history.</p>
              <div className="p02-actions">
                <button
                  className="p02-secondary"
                  type="button"
                  disabled={action.busy || !observed}
                  onClick={() => {
                    setReservedTarget(r);
                    setTopUp('');
                  }}
                >
                  Top up reserve
                </button>
                {BigInt(r.debt) > 0n &&
                  BigInt(r.nativeBalance) >= BigInt(r.debt) && (
                    <SignButton
                      wallet={wallet}
                      chain={r.chainId}
                      disabled={action.busy || !observed}
                      confirm={() => void reserveWrite('coverDebt', r)}
                    >
                      Cover provider debt
                    </SignButton>
                  )}
              </div>
              {BigInt(r.debt) > BigInt(r.nativeBalance) && (
                <p>
                  Top up the reserve from your wallet to pay the provider debt.
                </p>
              )}
            </article>
          ))}
        </div>
        {reservedTarget && (
          <div className="p02-review">
            <h3>Review {chainName(reservedTarget.chainId)} funding</h3>
            <p>
              Funding target <Reference value={reservedTarget.target} /> ·
              provider <Reference value={reservedTarget.provider} />
            </p>
            <div className="p02-form">
              <label>
                Top-up amount ({nativeUnit(reservedTarget.chainId)})
                <input
                  inputMode="decimal"
                  value={topUp}
                  onChange={(e) => setTopUp(e.target.value)}
                  placeholder="0.000"
                />
              </label>
              <SignButton
                wallet={wallet}
                chain={reservedTarget.chainId}
                disabled={action.busy || !observed}
                confirm={() => void reserveWrite('fundReserve', reservedTarget)}
              >
                Confirm reserve top-up
              </SignButton>
            </div>
          </div>
        )}
        {view && view.sponsorFunding.some((r) => r.address) && (
          <div className="p02-funding-grid">
            {view.sponsorFunding
              .filter((r) => r.address)
              .map((r) => (
                <article key={r.chainId}>
                  <header>
                    <ChainTag id={r.chainId} />
                    <Chip>Facilitator sponsor</Chip>
                  </header>
                  <dl className="p02-summary">
                    <div>
                      <dt>Sponsor contract/account</dt>
                      <dd>
                        <Reference value={r.address!} />
                      </dd>
                    </div>
                    <div>
                      <dt>Native balance</dt>
                      <dd>{eth(r.nativeBalance)}</dd>
                    </div>
                  </dl>
                  <Observation value={r.observation} />
                </article>
              ))}
          </div>
        )}
        {!view && <Empty>Native balances unavailable.</Empty>}
      </Panel>
      <Panel title="Pool controls" icon={<Layers3 size={21} />}>
        <p>
          These controls require the assigned operator address and a transaction
          on the selected chain.
        </p>
        {pause.error && <Notice alert>{pause.error}</Notice>}
        <dl className="p02-summary">
          <div>
            <dt>Coordinator pause</dt>
            <dd>
              {pause.value
                ? pause.value.pool
                  ? 'Paused'
                  : 'Open'
                : pause.error
                  ? 'Unknown'
                  : 'Loading…'}
            </dd>
          </div>
          {pause.value?.routes.map((r) => (
            <div key={r.chainId}>
              <dt>{chainName(r.chainId)} router pause</dt>
              <dd>{r.paused ? 'Paused' : 'Open'}</dd>
            </div>
          ))}
          <div>
            <dt>Authorized actor</dt>
            <dd>
              <Reference value={account} />
            </dd>
          </div>
          <div>
            <dt>Share epoch</dt>
            <dd>
              {pool.value
                ? ['Open', 'Closing', 'Priced'][pool.value.phase]
                : pool.error
                  ? 'Unknown'
                  : 'Loading…'}
            </dd>
          </div>
        </dl>
        <div className="p02-actions">
          {pause.value && !pause.error && (
            <button
              className="p02-secondary"
              type="button"
              disabled={action.busy}
              onClick={() => setPauseReview(!pause.value!.pool)}
            >
              {pause.value.pool ? 'Review pool resume' : 'Review pool pause'}
            </button>
          )}
          {pool.value?.phase === 0 && (
            <SignButton
              wallet={wallet}
              chain={coordId}
              disabled={action.busy}
              confirm={() => void epoch('closeEpoch')}
            >
              Close epoch
            </SignButton>
          )}
          {pool.value && pool.value.phase !== 0 && (
            <SignButton
              wallet={wallet}
              chain={coordId}
              disabled={action.busy}
              confirm={() => void epoch('retryEpoch')}
            >
              Retry epoch delivery
            </SignButton>
          )}
          {pool.value?.phase === 1 && (
            <SignButton
              wallet={wallet}
              chain={coordId}
              disabled={action.busy}
              confirm={() => void epoch('priceEpoch')}
            >
              Price epoch
            </SignButton>
          )}
        </div>
        {pauseReview !== undefined && (
          <div className="p02-review">
            <h3>
              {pauseReview ? 'Pause new pool Sweeps' : 'Resume new pool Sweeps'}
            </h3>
            <p>
              Scope is the Base / Unichain pool coordinator. Already committed
              payouts remain payable and x402 payment configuration remains
              active.
            </p>
            <SignButton
              wallet={wallet}
              chain={coordId}
              disabled={action.busy}
              confirm={() => void setPaused(pauseReview)}
            >
              {pauseReview ? 'Confirm pool pause' : 'Confirm pool resume'}
            </SignButton>
          </div>
        )}
        <div className="p02-control-forms">
          <div className="p02-form">
            <h3>Inventory reconciliation</h3>
            <label>
              Snapshot chain
              <Select
                value={snapshotChain}
                onChange={(e) => setSnapshotChain(Number(e.target.value))}
              >
                {d.routes.map(({ chainId }) => (
                  <option key={chainId} value={chainId}>
                    {chainName(chainId)}
                  </option>
                ))}
              </Select>
            </label>
            <SignButton
              wallet={wallet}
              chain={coordId}
              disabled={action.busy}
              confirm={() => void reconcile()}
            >
              Request inventory snapshot
            </SignButton>
          </div>
        </div>
      </Panel>
      <Receipt action={action} />
    </>
  );
}

function Directions({
  view,
  chains,
}: {
  view: PooledTreasuryView;
  chains: number[];
}) {
  const completed = view.intents.filter((i) => i.status === 'COMPLETED');
  return (
    <div className="p02-direction-table">
      {chains.map((chain) => {
        const matching = completed.filter(
          (i) => Number(i.terms.sourceChainId) === chain,
        );
        const volume = matching.reduce(
          (sum, i) => sum + BigInt(i.terms.grossDebit),
          0n,
        );
        const to = chains.find((other) => other !== chain)!;
        return (
          <div key={chain}>
            <Flow source={chain} destination={to} />
            <strong>{usd(volume)}</strong>
            <span>{matching.length} indexed fills</span>
          </div>
        );
      })}
    </div>
  );
}

function Economics({ view }: { view: PooledTreasuryView }) {
  const paid = view.fees
    .filter((f) => f.kind === 'collected')
    .reduce((sum, fee) => sum + BigInt(fee.operatorFee), 0n);
  const allocated = view.fees
    .filter((f) => f.kind === 'allocated')
    .reduce((sum, fee) => sum + BigInt(fee.poolFee ?? 0), 0n);
  const chainIds = [
    ...new Set(
      [...view.costs, ...view.sponsorship].map(({ chainId }) => chainId),
    ),
  ].sort();
  return (
    <>
      <dl className="p02-summary">
        <div>
          <dt>Collected operator fees</dt>
          <dd>{usd(paid)}</dd>
        </div>
        <div>
          <dt>Allocated pool fees</dt>
          <dd>{usd(allocated)}</dd>
        </div>
      </dl>
      <p>
        Native network costs and USDC fee income have separate denominations.
      </p>
      {chainIds.length ? (
        <div className="p02-records">
          {chainIds.map((id) => {
            const costs = view.costs.filter((r) => r.chainId === id);
            const sponsor = view.sponsorship
              .filter((r) => r.chainId === id)
              .reduce((sum, r) => sum + BigInt(r.nativeFee), 0n);
            const dated = costs
              .flatMap((r) =>
                r.status === 'blocked' ? [] : [BigInt(r.observation.timestamp)],
              )
              .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            return (
              <article key={id}>
                <header>
                  <ChainTag id={id} />
                </header>
                <dl className="p02-summary">
                  <div>
                    <dt>Protocol transaction spend</dt>
                    <dd>
                      {eth(
                        costs.reduce(
                          (sum, r) => sum + BigInt(r.nativeFee ?? 0),
                          0n,
                        ),
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Facilitator sponsorship spend</dt>
                    <dd>{eth(sponsor)}</dd>
                  </div>
                  <div>
                    <dt>Blocked cost observations</dt>
                    <dd>
                      {costs.filter((r) => r.status === 'blocked').length}
                    </dd>
                  </div>
                </dl>
                {dated.length > 0 && (
                  <p>
                    Protocol spend observed {when(dated[0]!)} through{' '}
                    {when(dated.at(-1)!)}.
                  </p>
                )}
              </article>
            );
          })}
        </div>
      ) : (
        <Empty>No costs have been indexed.</Empty>
      )}
    </>
  );
}
