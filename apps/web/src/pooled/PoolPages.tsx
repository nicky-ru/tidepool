import { useState } from 'react';
import {
  ArrowRight,
  CircleDollarSign,
  Droplets,
  Scale,
  Wallet,
} from 'lucide-react';
import { parseUsdc } from '@reactive402/shared';
import type {
  PooledDeployment,
  PooledTreasuryView,
} from '@reactive402/shared/pooled';
import { erc20Abi, isAddressEqual } from 'viem';
import {
  chainName,
  fresh,
  get,
  requireFresh,
  requireRegistry,
  requireRoute,
  shares,
  short,
  usd,
  useAction,
  useRead,
  V,
  when,
  type LocalWallet,
} from './local.js';
import {
  funding,
  lpRequests,
  ownedShares,
  poolTerms,
  shareRegister,
} from './pool-data.js';
import {
  Buckets,
  ChainTag,
  Chip,
  Empty,
  Notice,
  PageHead,
  Panel,
  Receipt,
  Reference,
  TransactionRef,
  SignButton,
} from './ui.js';

export type PoolContext = {
  deployment: PooledDeployment;
  view: PooledTreasuryView | undefined;
  viewError: string | undefined;
  refresh: () => void;
  wallet: LocalWallet;
};

export function Pools({ deployment, view, viewError }: PoolContext) {
  const live = view && fresh(view, viewError);
  return (
    <>
      <PageHead eyebrow="Liquidity network" title="Pools">
        Compare spendable USDC across chains. Supply liquidity to support
        treasury Sweeps and participate in pool fees.
      </PageHead>
      <section className="p02-pool-list" aria-label="Available pools">
        <article className="p02-pool-card">
          <div className="p02-pool-card-head">
            <span className="p02-icon-tile">
              <CircleDollarSign size={27} />
            </span>
            <div>
              <h2>Base / Unichain USDC</h2>
              <p>One pool · two settlement chains</p>
            </div>
            <Chip tone={live ? 'ready' : 'warn'}>
              {live
                ? 'Live inventory'
                : view
                  ? 'Stale inventory'
                  : 'Read unavailable'}
            </Chip>
          </div>
          <div className="p02-card-balances">
            {deployment.routes.map((route) => {
              const inventory = view?.inventory.find(
                (i) => i.chainId === route.chainId,
              );
              return (
                <div className="p02-card-chain" key={route.chainId}>
                  <ChainTag id={route.chainId} />
                  <strong>{usd(inventory?.free)}</strong>
                  <span>Free inventory</span>
                  <small>{usd(inventory?.payoutReserved)} reserved</small>
                </div>
              );
            })}
          </div>
          <div className="p02-pool-card-foot">
            <p>
              {view
                ? `Treasury read ${when(view.timestamp)}`
                : 'Waiting for the local treasury service.'}
            </p>
            <a className="p02-button" href={`/pools/${deployment.pool.poolId}`}>
              Open pool <ArrowRight size={17} />
            </a>
          </div>
        </article>
      </section>
    </>
  );
}

export function PoolDetail(context: PoolContext) {
  const { deployment, view, viewError } = context;
  const items = deployment.routes.map((route) => {
    const v = view?.inventory.find((i) => i.chainId === route.chainId);
    return {
      chainId: route.chainId,
      free: v?.free ?? null,
      reserved: v?.payoutReserved ?? null,
      held: v?.exitClaims ?? null,
      status: viewError ? 'Stale' : (v?.state ?? 'Unknown'),
      observation: v?.inventoryRead ?? null,
    };
  });
  const fees = view?.fees.filter((fee) => fee.kind === 'allocated');
  return (
    <>
      <p className="p02-crumb">
        <a href="/pools">Pools</a> / USDC
      </p>
      <PageHead
        eyebrow="Pool detail"
        title="Base / Unichain USDC"
        action={
          <a className="p02-button p02-mobile-supply" href="#provide-liquidity">
            Provide liquidity <ArrowRight size={17} />
          </a>
        }
      >
        This pool funds local USDC payouts on Base and Unichain. Deposits earn
        shares when a pricing epoch credits them.
      </PageHead>
      <div className="p02-grid-with-side p02-detail-grid">
        <Panel title="Pooled inventory" icon={<Droplets size={21} />}>
          <Buckets items={items} entity="pooled inventory" />
        </Panel>
        <Deposit {...context} />
        <Panel title="Pool fees and volume" icon={<Scale size={21} />}>
          <p>
            Each settled fill allocates a pool fee to pooled capital and a
            separate operator fee to its designated recipient. Share value moves
            with the pool’s available assets and can fall.
          </p>
          {fees?.length ? (
            <div className="p02-table-frame">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Allocation</th>
                    <th scope="col">Source</th>
                    <th scope="col">Gross volume</th>
                    <th scope="col">Pool fee</th>
                    <th scope="col">Operator fee</th>
                  </tr>
                </thead>
                <tbody>
                  {[...fees].reverse().map((fee) => (
                    <tr key={fee.matchId}>
                      <td>{when(fee.observation.timestamp)}</td>
                      <td>
                        <ChainTag id={fee.chainId} />
                      </td>
                      <td>{usd(fee.gross)}</td>
                      <td>{usd(fee.poolFee)}</td>
                      <td>{usd(fee.operatorFee)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>
              {view
                ? 'No fee allocations have been observed for this deployment.'
                : 'Fee history is unavailable.'}
            </Empty>
          )}
        </Panel>
      </div>
    </>
  );
}

function Deposit({
  deployment: d,
  view,
  viewError,
  wallet,
  refresh,
}: PoolContext) {
  const [editing, setEditing] = useState(false);
  const [chainId, setChain] = useState(d.routes[0]!.chainId);
  const [amount, setAmount] = useState('');
  const [proposal, setProposal] = useState<{
    amount: bigint;
    minimum: bigint;
    free: bigint;
  }>();
  const account = wallet.account;
  const key = account && `${d.deploymentId}:${chainId}:${account}`;
  const balance = useRead(editing ? key : undefined, () =>
    funding(d, chainId, account!),
  );
  const overall = useRead(editing ? d.deploymentId : undefined, () =>
    poolTerms(d),
  );
  const position = useRead(
    editing && account ? `${d.deploymentId}:${account}` : undefined,
    () => ownedShares(d, account!),
  );
  const refreshAction = () => {
    refresh();
    balance.refresh();
    overall.refresh();
    position.refresh();
  };
  const action = useAction(d, account, 'deposit', refreshAction);
  const side = overall.value?.sides.find((s) => s.chainId === chainId);
  const canUse = !!view && fresh(view, viewError);
  const route = d.routes.find((r) => r.chainId === chainId)!;
  const needApproval = Boolean(
    proposal && balance.value && balance.value.allowance < proposal.amount,
  );
  async function calculate(value: bigint) {
    requireFresh(view, viewError);
    const read = await get<PooledTreasuryView>('/treasury');
    if (read.deploymentId !== d.deploymentId)
      throw new Error('Treasury deployment changed.');
    requireFresh(read, undefined);
    const [terms, walletState, lp] = await Promise.all([
      poolTerms(d),
      funding(d, chainId, account!),
      ownedShares(d, account!),
    ]);
    const current = terms.sides.find((s) => s.chainId === chainId)!;
    if (walletState.balance < value)
      throw new Error(
        `Funding account needs ${usd(value - walletState.balance)} more on ${chainName(chainId)}.`,
      );
    if (terms.impaired || terms.phase !== 0)
      throw new Error('Pool pricing is unavailable while the epoch is gated.');
    if (
      (terms.supply > 0n && terms.nav === 0n) ||
      (terms.supply === 0n &&
        (terms.nav > 0n || terms.sides.some((s) => s.priorClaims > 0n)))
    )
      throw new Error(
        'The pool is waiting for an epoch that can price new shares.',
      );
    const minimum =
      terms.supply === 0n ? value : (value * terms.supply) / terms.nav;
    if (value <= 0n || minimum === 0n)
      throw new Error('Enter an amount that buys at least one atomic share.');
    if (current.free + value > current.cap || lp.owned + minimum > terms.cap)
      throw new Error(
        'This amount exceeds the current chain or per-wallet share cap.',
      );
    return {
      amount: value,
      minimum,
      free: current.free,
      allowance: walletState.allowance,
    };
  }
  async function submit(approve: boolean) {
    await action.run(
      approve ? 'USDC approval' : 'Liquidity deposit',
      chainId,
      async () => {
        if (!account || !proposal)
          throw new Error('Review a deposit for this funding account first.');
        const updated = await calculate(proposal.amount);
        if (
          updated.minimum !== proposal.minimum ||
          updated.free !== proposal.free
        ) {
          setProposal(undefined);
          throw new Error(
            'Pool pricing or destination inventory changed. Review the updated deposit.',
          );
        }
        const rpc = requireRoute(d, chainId);
        if (approve) {
          if (updated.allowance >= proposal.amount)
            throw new Error(
              'Approval is already available. Confirm the deposit.',
            );
          const { request } = await (
            await rpc
          ).rpc.simulateContract({
            abi: erc20Abi,
            address: route.token,
            functionName: 'approve',
            args: [route.poolVault, proposal.amount],
            account,
          });
          return action.send(
            wallet,
            chainId,
            account,
            request,
            `Approve the pool vault to transfer exactly ${usd(proposal.amount)}.`,
          );
        }
        if (updated.allowance < proposal.amount)
          throw new Error(
            'Approve the exact USDC amount before confirming the deposit.',
          );
        const { request } = await (
          await rpc
        ).rpc.simulateContract({
          abi: V,
          address: route.poolVault,
          functionName: 'queueDeposit',
          args: [proposal.amount, proposal.minimum],
          account,
        });
        return action.send(
          wallet,
          chainId,
          account,
          request,
          `Queue ${usd(proposal.amount)} for a minimum of ${shares(proposal.minimum)}.`,
        );
      },
    );
  }
  return (
    <Panel
      id="provide-liquidity"
      title="Provide liquidity"
      icon={<Wallet size={20} />}
    >
      <p>
        Supply from your connected wallet into this pool. An approval and the
        deposit are separate wallet actions.
      </p>
      {!editing ? (
        <button
          type="button"
          disabled={!wallet.ready}
          onClick={() => setEditing(true)}
        >
          Provide liquidity
        </button>
      ) : (
        <div className="p02-form">
          <label>
            Deposit chain
            <select
              value={chainId}
              disabled={action.busy}
              onChange={(e) => {
                setChain(Number(e.target.value));
                setProposal(undefined);
              }}
            >
              {d.routes.map(({ chainId }) => (
                <option value={chainId} key={chainId}>
                  {chainName(chainId)}
                </option>
              ))}
            </select>
          </label>
          <div className="p02-field-display">
            <span>Funding account</span>
            {account ? (
              <Reference value={account} full />
            ) : (
              <button type="button" onClick={() => void wallet.connect()}>
                Connect wallet
              </button>
            )}
          </div>
          {account && (
            <p>
              {balance.error
                ? 'Balance read unavailable'
                : balance.value
                  ? `${usd(balance.value.balance)} in wallet`
                  : 'Reading wallet balance…'}
            </p>
          )}
          <label>
            Deposit amount (USDC)
            <input
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              disabled={action.busy}
              onChange={(e) => {
                setAmount(e.target.value);
                setProposal(undefined);
              }}
            />
          </label>
          {side && (
            <p>
              Chain cap {usd(side.cap)} · current free {usd(side.free)}
            </p>
          )}
          {overall.error && <Notice alert>{overall.error}</Notice>}
          {!canUse && (
            <Notice alert>
              Live inventory is unavailable. Refresh before reviewing a deposit.
            </Notice>
          )}
          <button
            type="button"
            className="p02-secondary"
            disabled={!account || !canUse || action.busy || !balance.value}
            onClick={() =>
              void action.run('', chainId, async () => {
                setProposal(await calculate(parseUsdc(amount)));
              })
            }
          >
            Review deposit
          </button>
          {proposal && (
            <div className="p02-review">
              <h3>Deposit review</h3>
              <dl className="p02-summary">
                <div>
                  <dt>Wallet debit</dt>
                  <dd>{usd(proposal.amount)}</dd>
                </div>
                <div>
                  <dt>Minimum shares</dt>
                  <dd>{shares(proposal.minimum)}</dd>
                </div>
                <div>
                  <dt>Projected free if credited</dt>
                  <dd>{usd(proposal.free + proposal.amount)}</dd>
                </div>
                <div>
                  <dt>Approval</dt>
                  <dd>
                    {needApproval
                      ? `${usd(proposal.amount)} required`
                      : 'Available'}
                  </dd>
                </div>
              </dl>
              <p>
                Pricing rounds down to an atomic share. A deposit remains
                pending until it is priced in an epoch. A queued deposit can be
                returned from My liquidity.
              </p>
              <SignButton
                wallet={wallet}
                chain={chainId}
                disabled={action.busy || !canUse}
                confirm={() => void submit(needApproval)}
              >
                {needApproval ? 'Approve USDC' : 'Confirm deposit'}
              </SignButton>
            </div>
          )}
        </div>
      )}
      <Receipt action={action} />
      <a href="/liquidity" className="p02-inline-link">
        View my liquidity <ArrowRight size={15} />
      </a>
    </Panel>
  );
}

export function Liquidity(context: PoolContext) {
  const { deployment: d, view, viewError, wallet, refresh } = context;
  const { account } = wallet;
  const key = account && `${d.deploymentId}:${account}`;
  const terms = useRead(d.deploymentId, () => poolTerms(d));
  const position = useRead(key, () => ownedShares(d, account!));
  const requests = useRead(key, () => lpRequests(d, account!));
  const actionRefresh = () => {
    refresh();
    position.refresh();
    requests.refresh();
    terms.refresh();
  };
  const action = useAction(d, account, 'liquidity', actionRefresh);
  const [amount, setAmount] = useState('');
  const [withdrawal, setWithdrawal] = useState<{
    units: bigint;
    basket: [bigint, bigint];
  }>();
  const valuation =
    terms.value && position.value && terms.value.supply > 0n
      ? (position.value.owned * terms.value.nav) / terms.value.supply
      : terms.value && position.value
        ? 0n
        : undefined;
  const unlocked =
    position.value && position.value.owned - position.value.locked;

  async function quote(units: bigint) {
    requireFresh(view, viewError);
    const latest = await get<PooledTreasuryView>('/treasury');
    requireFresh(latest, undefined);
    if (latest.deploymentId !== d.deploymentId)
      throw new Error('Treasury deployment changed.');
    const [pool, owner] = await Promise.all([
      poolTerms(d),
      ownedShares(d, account!),
    ]);
    if (units <= 0n || units > owner.owned - owner.locked)
      throw new Error('Enter an amount within your unlocked shares.');
    if (pool.phase !== 0 || pool.impaired || pool.supply === 0n)
      throw new Error(
        'Wait for the pool to reopen before reviewing redemption.',
      );
    const basket: [bigint, bigint] = [
      (pool.sides[0]!.free * units) / pool.supply,
      (pool.sides[1]!.free * units) / pool.supply,
    ];
    if (basket[0] + basket[1] === 0n)
      throw new Error(
        'Current free inventory cannot deliver proceeds for this share amount.',
      );
    return { units, basket };
  }

  async function confirm() {
    await action.run('Withdrawal request', d.coordinator.chainId, async () => {
      if (!account || !withdrawal)
        throw new Error('Review the withdrawal for this wallet.');
      const current = await quote(withdrawal.units);
      if (
        current.basket.some(
          (value, index) => value !== withdrawal.basket[index],
        )
      ) {
        setWithdrawal(undefined);
        throw new Error(
          'The redemption basket changed. Review the updated amounts.',
        );
      }
      const { coord } = await requireRegistry(d);
      const { request } = await coord.simulateContract({
        ...shareRegister(d),
        functionName: 'queueExit',
        args: [withdrawal.units, withdrawal.basket],
        account,
      });
      return action.send(
        wallet,
        d.coordinator.chainId,
        account,
        request,
        `Lock ${shares(withdrawal.units)} for redemption in the next eligible epoch.`,
      );
    });
  }

  return (
    <>
      <PageHead eyebrow="Participant workspace" title="My liquidity">
        Track shares, queued deposits and redemption claims for your connected
        wallet.
      </PageHead>
      {!account ? (
        <Panel title="Connect to view your position">
          <p>
            Your USDC and pool shares are associated with the wallet that
            supplied liquidity.
          </p>
          <button type="button" onClick={() => void wallet.connect()}>
            Connect wallet
          </button>
        </Panel>
      ) : (
        <>
          <div className="p02-grid-with-side">
            <div className="p02-stack">
              <Panel title="Pool position" icon={<Droplets size={21} />}>
                <div className="p02-hero-stat">
                  <strong>
                    {position.value ? shares(position.value.owned) : 'Unknown'}
                  </strong>
                  <span>Base / Unichain pool</span>
                </div>
                <dl className="p02-summary">
                  <div>
                    <dt>Estimated pool value</dt>
                    <dd>{usd(valuation)}</dd>
                  </div>
                  <div>
                    <dt>Unlocked shares</dt>
                    <dd>
                      {unlocked === undefined ? 'Unknown' : shares(unlocked)}
                    </dd>
                  </div>
                  <div>
                    <dt>Shares in withdrawal requests</dt>
                    <dd>
                      {position.value
                        ? shares(position.value.locked)
                        : 'Unknown'}
                    </dd>
                  </div>
                </dl>
                {position.value && (
                  <p className="p02-observation">
                    Position read {when(position.value.timestamp)} · Lasna block{' '}
                    {position.value.blockNumber.toString()}
                  </p>
                )}
                {position.error && (
                  <Notice alert>
                    {position.error}{' '}
                    <button
                      type="button"
                      className="p02-text-button"
                      onClick={position.refresh}
                    >
                      Retry position
                    </button>
                  </Notice>
                )}
                <p>
                  Redemptions use a two-chain basket of free inventory.
                  Estimated share value spans the pool. Only a paid local claim
                  is spendable on that chain.
                </p>
              </Panel>
              <Panel title="Deposit requests">
                {requests.error && (
                  <Notice alert>
                    {requests.error}{' '}
                    <button
                      type="button"
                      className="p02-text-button"
                      onClick={requests.refresh}
                    >
                      Retry requests
                    </button>
                  </Notice>
                )}
                {requests.value?.deposits.length ? (
                  <div className="p02-records">
                    {requests.value.deposits.map((item) => (
                      <article key={item.id}>
                        <header>
                          <ChainTag id={item.chainId} />
                          <Chip tone={item.state === 3 ? 'ready' : 'neutral'}>
                            {
                              [
                                'Unknown',
                                'Queued',
                                'Sealed',
                                'Credited',
                                'Returned',
                              ][item.state]
                            }
                          </Chip>
                        </header>
                        <strong>{usd(item.amount)}</strong>
                        <p>
                          {item.credited === undefined
                            ? item.state === 4
                              ? 'USDC returned'
                              : `Pending share pricing · minimum ${shares(item.minimum)}`
                            : `${shares(item.credited)} credited`}
                        </p>
                        <div className="p02-references">
                          <span>
                            Deposit{' '}
                            <TransactionRef
                              chain={item.chainId}
                              hash={item.transactionHash}
                            />
                          </span>
                          {item.creditHash && (
                            <span>
                              Credit{' '}
                              <TransactionRef
                                chain={d.coordinator.chainId}
                                hash={item.creditHash}
                              />
                            </span>
                          )}
                        </div>
                        {item.state === 1 && (
                          <SignButton
                            wallet={wallet}
                            chain={item.chainId}
                            disabled={action.busy || !!requests.error}
                            confirm={() =>
                              void action.run(
                                'Deposit return',
                                item.chainId,
                                async () => {
                                  const { rpc, route } = await requireRoute(
                                    d,
                                    item.chainId,
                                  );
                                  const { request } =
                                    await rpc.simulateContract({
                                      abi: V,
                                      address: route.poolVault,
                                      functionName: 'returnDeposit',
                                      args: [item.id],
                                      account,
                                    });
                                  return action.send(
                                    wallet,
                                    item.chainId,
                                    account,
                                    request,
                                    `Return ${usd(item.amount)} from the queue to the funding wallet.`,
                                  );
                                },
                              )
                            }
                          >
                            Return queued deposit
                          </SignButton>
                        )}
                      </article>
                    ))}
                  </div>
                ) : (
                  <Empty>
                    {requests.value
                      ? 'This wallet has no deposit requests.'
                      : 'Reading deposit requests…'}
                  </Empty>
                )}
              </Panel>
              <Panel title="Withdrawal requests">
                {requests.value?.exits.length ? (
                  <div className="p02-records">
                    {requests.value.exits.map((exit) => (
                      <article key={exit.id}>
                        <header>
                          <strong>
                            {exit.units === 0n
                              ? 'Released'
                              : shares(exit.units)}
                          </strong>
                          <Chip>
                            {exit.pricedEpoch > 0n
                              ? `Priced in epoch ${exit.pricedEpoch}`
                              : exit.units === 0n
                                ? 'Unlocked'
                                : 'Pending pricing'}
                          </Chip>
                        </header>
                        <p>
                          Request{' '}
                          <TransactionRef
                            chain={d.coordinator.chainId}
                            hash={exit.transactionHash}
                          />
                        </p>
                        {exit.claims
                          .filter((claim) => claim.amount > 0n)
                          .map((claim) => (
                            <div key={claim.chainId} className="p02-claim">
                              <ChainTag id={claim.chainId} />
                              <strong>{usd(claim.amount)}</strong>
                              <Chip>{claim.state}</Chip>
                              {claim.state === 'claimable' && (
                                <SignButton
                                  wallet={wallet}
                                  chain={claim.chainId}
                                  disabled={action.busy || !!requests.error}
                                  confirm={() =>
                                    void action.run(
                                      'Redemption claim',
                                      claim.chainId,
                                      async () => {
                                        const { rpc, route } =
                                          await requireRoute(d, claim.chainId);
                                        const vault = {
                                          abi: V,
                                          address: route.poolVault,
                                        } as const;
                                        const bound = await rpc.readContract({
                                          ...vault,
                                          functionName: 'claims',
                                          args: [exit.id],
                                        });
                                        if (
                                          bound[0] !== exit.id ||
                                          !isAddressEqual(bound[1], account) ||
                                          bound[2] === 0n
                                        )
                                          throw new Error(
                                            'No claimable redemption for this wallet.',
                                          );
                                        const { request } =
                                          await rpc.simulateContract({
                                            ...vault,
                                            functionName: 'claimExit',
                                            args: [exit.id],
                                            account,
                                          });
                                        return action.send(
                                          wallet,
                                          claim.chainId,
                                          account,
                                          request,
                                          `Claim ${usd(bound[2])} to your wallet.`,
                                        );
                                      },
                                    )
                                  }
                                >
                                  Claim {chainName(claim.chainId)} proceeds
                                </SignButton>
                              )}
                            </div>
                          ))}
                        {exit.units > 0n &&
                          exit.pricedEpoch === 0n &&
                          requests.value?.phase === 0 && (
                            <SignButton
                              wallet={wallet}
                              chain={d.coordinator.chainId}
                              disabled={action.busy || !!requests.error}
                              confirm={() =>
                                void action.run(
                                  'Withdrawal released',
                                  d.coordinator.chainId,
                                  async () => {
                                    const { coord } = await requireRegistry(d);
                                    const { request } =
                                      await coord.simulateContract({
                                        ...shareRegister(d),
                                        functionName: 'unlock',
                                        args: [exit.id],
                                        account,
                                      });
                                    return action.send(
                                      wallet,
                                      d.coordinator.chainId,
                                      account,
                                      request,
                                      `Release this request and unlock ${shares(exit.units)}.`,
                                    );
                                  },
                                )
                              }
                            >
                              Release unpriced request
                            </SignButton>
                          )}
                      </article>
                    ))}
                  </div>
                ) : (
                  <Empty>
                    {requests.value
                      ? 'This wallet has no withdrawal requests.'
                      : 'Reading withdrawal requests…'}
                  </Empty>
                )}
              </Panel>
            </div>
            <Panel title="Review withdrawal" icon={<Scale size={20} />}>
              <p>
                Withdrawals lock shares until a pricing epoch. The basket is
                limited by current free inventory on each chain. Network fees
                are payable in native currency and pool losses can reduce
                proceeds.
              </p>
              <div className="p02-form">
                <label>
                  Shares to redeem
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value);
                      setWithdrawal(undefined);
                    }}
                    placeholder="0.00"
                    disabled={action.busy}
                  />
                </label>
                <button
                  type="button"
                  className="p02-secondary"
                  disabled={
                    action.busy ||
                    !unlocked ||
                    !!position.error ||
                    !!terms.error ||
                    !view ||
                    !fresh(view, viewError)
                  }
                  onClick={() =>
                    void action.run('', d.coordinator.chainId, async () => {
                      setWithdrawal(await quote(parseUsdc(amount)));
                    })
                  }
                >
                  Review withdrawal
                </button>
                {withdrawal && (
                  <div className="p02-review">
                    <h3>Withdrawal review</h3>
                    <p>
                      {shares(withdrawal.units)} will be locked. Each estimate
                      rounds down to one atomic USDC unit. Your request releases
                      its shares if either minimum is missed when priced.
                    </p>
                    <dl className="p02-summary">
                      {d.routes.map((route, index) => (
                        <div key={route.chainId}>
                          <dt>{chainName(route.chainId)} minimum</dt>
                          <dd>{usd(withdrawal.basket[index]!)}</dd>
                        </div>
                      ))}
                    </dl>
                    <SignButton
                      wallet={wallet}
                      chain={d.coordinator.chainId}
                      disabled={action.busy}
                      confirm={() => void confirm()}
                    >
                      Confirm withdrawal
                    </SignButton>
                  </div>
                )}
              </div>
              <p>Pool {short(d.pool.poolId)}</p>
              <Receipt action={action} />
            </Panel>
          </div>
        </>
      )}
    </>
  );
}
