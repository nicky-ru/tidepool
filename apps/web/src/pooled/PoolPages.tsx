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
import { erc20Abi, formatUnits, isAddressEqual } from 'viem';
import {
  chainName,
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
  lpFeesEarned,
  lpRequests,
  ownedShares,
  poolTerms,
  readPoolInventory,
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
  Select,
  SignButton,
} from './ui.js';

export type PoolContext = {
  deployment: PooledDeployment;
  view: PooledTreasuryView | undefined;
  viewError: string | undefined;
  refresh: () => void;
  wallet: LocalWallet;
};

function usePoolInventory(deployment: PooledDeployment) {
  const [first, second] = deployment.routes;
  const interval = poolReadInterval(deployment);
  const base = useRead(
    `${deployment.deploymentId}:${first!.chainId}`,
    () => readPoolInventory(deployment, first!.chainId),
    interval,
  );
  const unichain = useRead(
    `${deployment.deploymentId}:${second!.chainId}`,
    () => readPoolInventory(deployment, second!.chainId),
    interval,
  );
  return [
    { ...base, chainId: first!.chainId },
    { ...unichain, chainId: second!.chainId },
  ];
}

function poolReadInterval(deployment: PooledDeployment) {
  return deployment.release === 'pooled-testnet-002' ? 12_000 : 3000;
}

export function Pools({ deployment }: PoolContext) {
  const reads = usePoolInventory(deployment);
  const unavailable = reads.some(({ error }) => error);
  const live = reads.every(({ value, error }) => value && !error);
  return (
    <>
      <PageHead title="Pools">
        Compare available USDC across networks. Supply liquidity to earn a share
        of pool fees.
      </PageHead>
      <table className="p02-pools-table" aria-label="Available pools">
        <thead>
          <tr>
            <th scope="col">Pool</th>
            {deployment.routes.map(({ chainId }) => (
              <th scope="col" key={chainId}>
                {chainName(chainId)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">
              <a
                className="p02-pool-name"
                href={`/pools/${deployment.pool.poolId}`}
              >
                <CircleDollarSign size={25} aria-hidden="true" />
                <span>Base / Unichain USDC</span>
                <ArrowRight size={16} aria-hidden="true" />
              </a>
              <div className="p02-pool-status">
                <Chip tone={live ? 'ready' : unavailable ? 'warn' : 'neutral'}>
                  {live
                    ? 'Live inventory'
                    : unavailable
                      ? 'Inventory incomplete'
                      : 'Reading inventory'}
                </Chip>
                {unavailable && (
                  <button
                    type="button"
                    className="p02-text-button"
                    onClick={() => reads.forEach((read) => read.refresh())}
                  >
                    Refresh inventory
                  </button>
                )}
              </div>
            </th>
            {reads.map(({ chainId, value, error }) => {
              const loading = !value && !error;
              return (
                <td
                  key={chainId}
                  aria-label={`${chainName(chainId)} inventory`}
                >
                  <strong>
                    {loading
                      ? 'Loading…'
                      : usd(error ? undefined : value?.free)}
                  </strong>
                  {!loading && ' available'}
                  <small>
                    {loading
                      ? 'Reading inventory…'
                      : `${usd(error ? undefined : value?.reserved)} reserved`}
                  </small>
                  {value && (
                    <small>
                      {error ? 'Last read' : 'Observed'} {when(value.timestamp)}
                    </small>
                  )}
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
    </>
  );
}

export function PoolDetail(context: PoolContext) {
  const { deployment, view, viewError } = context;
  const reads = usePoolInventory(deployment);
  const refreshInventory = () => reads.forEach((read) => read.refresh());
  const items = reads.map(({ chainId, value, error }) => ({
    chainId,
    free: !error && value ? value.free.toString() : null,
    reserved: !error && value ? value.reserved.toString() : null,
    held: !error && value ? value.priorClaims.toString() : null,
    loading: !error && !value,
    status: error
      ? 'Read unavailable'
      : !value
        ? 'Reading inventory'
        : value.deficit > 0n
          ? 'Inventory deficit'
          : 'ready',
    observation: value
      ? {
          chainId,
          blockNumber: value.blockNumber.toString(),
          timestamp: value.timestamp.toString(),
          blockHash: value.blockHash,
          txHash: null,
          logIndex: null,
        }
      : null,
  }));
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
          <button
            type="button"
            className="p02-text-button"
            onClick={refreshInventory}
          >
            Refresh inventory
          </button>
        </Panel>
        <Deposit {...context} refresh={refreshInventory} />
        <Panel title="Pool fees and volume" icon={<Scale size={21} />}>
          <p>
            Each settled fill allocates a pool fee to pooled capital and a
            separate operator fee to its designated recipient. Share value moves
            with the pool’s available assets and can fall.
          </p>
          {viewError && (
            <Notice alert>
              {view
                ? 'Fee history could not be refreshed. Showing previously observed fees.'
                : 'Fee history is unavailable.'}{' '}
              <button
                type="button"
                className="p02-text-button"
                onClick={context.refresh}
              >
                Retry fee history
              </button>
            </Notice>
          )}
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
            !viewError && (
              <Empty>
                {view
                  ? 'No fee allocations have been observed for this deployment.'
                  : 'Reading fee history…'}
              </Empty>
            )
          )}
        </Panel>
      </div>
    </>
  );
}

function poolIsOpen(terms: Awaited<ReturnType<typeof poolTerms>>) {
  return (
    terms.phase === 0 &&
    !terms.impaired &&
    terms.sides.every((side) => side.deficit === 0n)
  );
}

function Deposit({ deployment: d, wallet, refresh }: PoolContext) {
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
  const interval = poolReadInterval(d);
  const balance = useRead(
    editing ? key : undefined,
    () => funding(d, chainId, account!),
    interval,
  );
  const overall = useRead(
    editing ? d.deploymentId : undefined,
    () => poolTerms(d),
    interval,
  );
  const position = useRead(
    editing && account ? `${d.deploymentId}:${account}` : undefined,
    () => ownedShares(d, account!),
    interval,
  );
  const retryPoolReads = () => {
    balance.refresh();
    overall.refresh();
    position.refresh();
  };
  const action = useAction(d, account, 'deposit', () => {
    refresh();
    retryPoolReads();
  });
  const side = overall.value?.sides.find((s) => s.chainId === chainId);
  const canUse =
    !!overall.value &&
    !overall.error &&
    !!position.value &&
    !position.error &&
    !!balance.value &&
    !balance.error;
  const route = d.routes.find((r) => r.chainId === chainId)!;
  const needApproval = Boolean(
    proposal && balance.value && balance.value.allowance < proposal.amount,
  );
  async function calculate(value: bigint) {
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
    if (!poolIsOpen(terms))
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
        const reviewed = proposal;
        const validate = async () => {
          const updated = await calculate(reviewed.amount);
          if (
            updated.minimum !== reviewed.minimum ||
            updated.free !== reviewed.free
          ) {
            setProposal(undefined);
            throw new Error(
              'Pool pricing or destination inventory changed. Review the updated deposit.',
            );
          }
          if (approve && updated.allowance >= reviewed.amount)
            throw new Error(
              'Approval is already available. Confirm the deposit.',
            );
          if (!approve && updated.allowance < reviewed.amount)
            throw new Error(
              'Approve the exact USDC amount before confirming the deposit.',
            );
        };
        await validate();
        const { rpc } = await requireRoute(d, chainId);
        if (approve) {
          const { request } = await rpc.simulateContract({
            abi: erc20Abi,
            address: route.token,
            functionName: 'approve',
            args: [route.poolVault, reviewed.amount],
            account,
          });
          return action.send(
            wallet,
            chainId,
            account,
            request,
            `Approve the pool vault to transfer exactly ${usd(reviewed.amount)}.`,
            validate,
          );
        }
        const { request } = await rpc.simulateContract({
          abi: V,
          address: route.poolVault,
          functionName: 'queueDeposit',
          args: [reviewed.amount, reviewed.minimum],
          account,
        });
        return action.send(
          wallet,
          chainId,
          account,
          request,
          `Queue ${usd(reviewed.amount)} for a minimum of ${shares(reviewed.minimum)}.`,
          validate,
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
            <Select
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
            </Select>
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
          {(overall.error || balance.error || position.error) && (
            <Notice alert>
              Live inventory is unavailable. Retry the pool reads before
              reviewing a deposit.{' '}
              <button
                type="button"
                className="p02-text-button"
                onClick={retryPoolReads}
              >
                Retry pool reads
              </button>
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

const fullPositionPercent = 100_000_000n;

function poolPercentage(units: bigint, supply: bigint) {
  if (supply === 0n || units === 0n) return '0%';
  const precision = 10_000n;
  const percent = (units * 100n * precision) / supply;
  return percent === 0n ? '<0.0001%' : `${formatUnits(percent, 4)}%`;
}

export function Liquidity(context: PoolContext) {
  const { deployment: d, wallet } = context;
  const { account } = wallet;
  const key = account && `${d.deploymentId}:${account}`;
  const interval = poolReadInterval(d);
  const terms = useRead(key, () => poolTerms(d), interval);
  const position = useRead(key, () => ownedShares(d, account!), interval);
  const requests = useRead(key, () => lpRequests(d, account!), interval);
  const fees = useRead(key, () => lpFeesEarned(d, account!), 30_000);
  const actionRefresh = () => {
    position.refresh();
    requests.refresh();
    terms.refresh();
    fees.refresh();
  };
  const action = useAction(d, account, 'liquidity', actionRefresh);
  const [percent, setPercent] = useState('');
  const [withdrawal, setWithdrawal] = useState<{
    percentage: bigint;
    units: bigint;
    basket: [bigint, bigint];
  }>();
  const currentPosition = position.error ? undefined : position.value;
  const valuation =
    terms.value &&
    currentPosition &&
    !terms.error &&
    terms.value.supply === currentPosition.supply
      ? currentPosition.supply > 0n
        ? (currentPosition.owned * terms.value.nav) / currentPosition.supply
        : 0n
      : undefined;
  const unlocked =
    currentPosition && currentPosition.owned - currentPosition.locked;

  async function quote(percentage: bigint) {
    if (percentage <= 0n || percentage > fullPositionPercent)
      throw new Error('Enter a percentage greater than 0 and up to 100.');
    const [pool, owner] = await Promise.all([
      poolTerms(d),
      ownedShares(d, account!),
    ]);
    const units =
      ((owner.owned - owner.locked) * percentage) / fullPositionPercent;
    if (units === 0n)
      throw new Error(
        'This percentage is too small to withdraw. Enter a larger percentage.',
      );
    if (
      !poolIsOpen(pool) ||
      owner.supply === 0n ||
      pool.supply !== owner.supply
    )
      throw new Error(
        'Wait for the pool to reopen before reviewing redemption.',
      );
    const basket: [bigint, bigint] = [
      (pool.sides[0]!.free * units) / pool.supply,
      (pool.sides[1]!.free * units) / pool.supply,
    ];
    if (basket[0] + basket[1] === 0n)
      throw new Error(
        'Current pool liquidity cannot cover this withdrawal amount.',
      );
    return { percentage, units, basket };
  }

  async function confirm() {
    await action.run('Withdrawal request', d.coordinator.chainId, async () => {
      if (!account || !withdrawal)
        throw new Error('Review the withdrawal for this wallet.');
      const reviewed = withdrawal;
      const validate = async () => {
        const current = await quote(reviewed.percentage);
        if (
          current.units !== reviewed.units ||
          current.basket.some(
            (value, index) => value !== reviewed.basket[index],
          )
        ) {
          setWithdrawal(undefined);
          throw new Error(
            'The redemption basket changed. Review the updated amounts.',
          );
        }
      };
      await validate();
      const { coord } = await requireRegistry(d);
      const { request } = await coord.simulateContract({
        ...shareRegister(d),
        functionName: 'queueExit',
        args: [reviewed.units, reviewed.basket],
        account,
      });
      return action.send(
        wallet,
        d.coordinator.chainId,
        account,
        request,
        `Lock ${formatUnits(reviewed.percentage, 6)}% of your available position for withdrawal.`,
        validate,
      );
    });
  }

  return (
    <>
      <PageHead eyebrow="Participant workspace" title="My liquidity">
        Track your pool position, fees, deposits and withdrawals.
      </PageHead>
      {!account ? (
        <Panel title="Connect to view your position">
          <p>Connect the wallet you used to supply USDC.</p>
          <button type="button" onClick={() => void wallet.connect()}>
            Connect wallet
          </button>
        </Panel>
      ) : (
        <>
          <div className="p02-grid-with-side">
            <div className="p02-stack">
              <Panel title="My position" icon={<Droplets size={21} />}>
                <div className="p02-hero-stat">
                  <strong>
                    {currentPosition
                      ? poolPercentage(
                          currentPosition.owned,
                          currentPosition.supply,
                        )
                      : position.error
                        ? 'Unknown'
                        : 'Loading…'}
                  </strong>
                  <span>of total pool liquidity</span>
                </div>
                <dl className="p02-summary">
                  <div>
                    <dt>Estimated position value</dt>
                    <dd>
                      {valuation !== undefined
                        ? usd(valuation)
                        : position.error || terms.error
                          ? 'Unknown'
                          : 'Loading…'}
                    </dd>
                  </div>
                  <div>
                    <dt>Available position</dt>
                    <dd>
                      {currentPosition && unlocked !== undefined
                        ? poolPercentage(unlocked, currentPosition.supply)
                        : position.error
                          ? 'Unknown'
                          : 'Loading…'}
                    </dd>
                  </div>
                  <div>
                    <dt>Position in withdrawal requests</dt>
                    <dd>
                      {currentPosition
                        ? poolPercentage(
                            currentPosition.locked,
                            currentPosition.supply,
                          )
                        : position.error
                          ? 'Unknown'
                          : 'Loading…'}
                    </dd>
                  </div>
                  <div>
                    <dt>Estimated fees earned</dt>
                    <dd>
                      {fees.error
                        ? 'Unknown'
                        : fees.value === undefined
                          ? 'Calculating…'
                          : usd(fees.value)}
                    </dd>
                  </div>
                </dl>
                {fees.error && (
                  <Notice alert>
                    Fee history is unavailable.{' '}
                    <button
                      type="button"
                      className="p02-text-button"
                      onClick={fees.refresh}
                    >
                      Retry fees
                    </button>
                  </Notice>
                )}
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
                  Position percentages use the total pool on both networks. Fees
                  add to pool value and are reflected in withdrawal proceeds.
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
                              : 'Waiting for pool pricing'
                            : 'Added to your position'}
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
                              : 'Withdrawal request'}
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
                                      'Release this request and make that portion available again.',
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
                Withdrawals lock the selected portion until the next eligible
                pricing round. Proceeds depend on available USDC on each
                network. Network fees are paid in native currency.
              </p>
              {terms.error && (
                <Notice alert>
                  Pool inventory is unavailable.{' '}
                  <button
                    type="button"
                    className="p02-text-button"
                    onClick={terms.refresh}
                  >
                    Retry pool reads
                  </button>
                </Notice>
              )}
              <div className="p02-form">
                <label>
                  Percent of your available position to withdraw
                  <input
                    inputMode="decimal"
                    aria-describedby="liquidity-withdrawal-percent_help"
                    value={percent}
                    onChange={(e) => {
                      setPercent(e.target.value);
                      setWithdrawal(undefined);
                    }}
                    placeholder="0–100"
                    disabled={action.busy}
                  />
                </label>
                <small id="liquidity-withdrawal-percent_help">
                  Enter 100% to withdraw all of your available position.
                </small>
                <button
                  type="button"
                  className="p02-secondary"
                  disabled={
                    action.busy ||
                    !unlocked ||
                    !!position.error ||
                    !!terms.error ||
                    !terms.value
                  }
                  onClick={() =>
                    void action.run('', d.coordinator.chainId, async () => {
                      const input = percent.trim().replace(/%$/, '').trim();
                      if (!/^(?:0|[1-9]\d{0,2})(?:\.\d{1,6})?$/.test(input))
                        throw new Error(
                          'Enter a percentage from 0 to 100 with up to 6 decimal places.',
                        );
                      setWithdrawal(await quote(parseUsdc(input)));
                    })
                  }
                >
                  Review withdrawal
                </button>
                {withdrawal && (
                  <div className="p02-review">
                    <h3>Withdrawal review</h3>
                    <p>
                      {formatUnits(withdrawal.percentage, 6)}% of your available
                      position will be locked. Each estimate rounds down to the
                      smallest USDC unit. If either minimum is missed, the pool
                      releases the request back to your available position.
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
