import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatEther, isAddress } from 'viem';
import {
  CONFIG_MAX_AGE_MS,
  SPREAD,
  formatUsdc,
  parseUsdc,
  paymentOptions,
  validatePolicy,
  type Address,
  type Observed,
  type TreasuryAction,
  type TreasuryAdapter,
  type TreasurySnapshot,
  type TransactionRef,
} from '@reactive402/shared';

type Page =
  'Overview' | 'Settlement' | 'Configuration' | 'Recovery' | 'Export & history';
const pages: Page[] = [
  'Overview',
  'Settlement',
  'Configuration',
  'Recovery',
  'Export & history',
];
const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'Request failed';
const known = (value: Observed<bigint> | undefined, native = false) =>
  value?.kind === 'known'
    ? native
      ? `${formatEther(value.value)} ETH`
      : formatUsdc(value.value)
    : value?.kind === 'pending'
      ? 'Pending'
      : 'Unavailable';
const free = (balance: bigint, reserved: bigint) =>
  balance > reserved ? balance - reserved : 0n;
const tone = (value: string) =>
  ['READY', 'PAID', 'COMPLETED'].includes(value)
    ? 'positive'
    : ['REJECTED', 'NEEDS_RECONCILIATION', 'COMMITTED_UNPAID'].includes(value)
      ? 'warning'
      : 'neutral';
const label = (value: string) => value.replaceAll('_', ' ').toLowerCase();

export interface DashboardProps {
  adapter: TreasuryAdapter;
  account: Address | undefined;
  connect: () => void;
  walletLabel?: string;
  facilitatorUrl?: string;
  now?: () => number;
}

export function Dashboard({
  adapter,
  account,
  connect,
  walletLabel = 'Connect wallet',
  facilitatorUrl = 'http://127.0.0.1:4021',
  now = Date.now,
}: DashboardProps) {
  const [snapshot, setSnapshot] = useState<TreasurySnapshot | null>(null);
  const [page, setPage] = useState<Page>('Overview');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [tx, setTx] = useState<TransactionRef | null>(null);
  const [txState, setTxState] = useState<
    'idle' | 'submitting' | 'pending' | 'confirmed' | 'reverted' | 'unavailable'
  >('idle');
  const refresh = useCallback(async () => {
    try {
      setSnapshot(await adapter.read());
    } catch (e) {
      setError(errorText(e));
    }
  }, [adapter]);
  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const next = await adapter.read();
        if (active) setSnapshot(next);
      } catch (e) {
        if (active) setError(errorText(e));
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [adapter]);
  useEffect(() => {
    if (!tx || txState !== 'pending') return;
    let active = true;
    const timer = setInterval(() => {
      void adapter.receipt(tx).then(
        (state) => {
          if (active) {
            setTxState(state);
            if (state === 'confirmed') void refresh();
          }
        },
        (e) => {
          if (active) {
            setError(errorText(e));
            setTxState('unavailable');
          }
        },
      );
    }, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [adapter, tx, txState, refresh]);
  const act = async (action: TreasuryAction) => {
    if (!account) {
      setError('Connect the admitted wallet first.');
      return;
    }
    setError('');
    setNotice('');
    setTxState('submitting');
    try {
      const submitted = await adapter.submit(action, account);
      setTx(submitted);
      const state = await adapter.receipt(submitted);
      setTxState(state);
      setNotice(
        state === 'confirmed'
          ? 'Transaction confirmed. Waiting for authenticated state updates.'
          : state === 'pending'
            ? 'Transaction submitted. Awaiting receipt.'
            : state === 'reverted'
              ? 'Transaction reverted; no action confirmed.'
              : 'Receipt unavailable. Do not repeat a payment blindly.',
      );
      await refresh();
    } catch (e) {
      setError(errorText(e));
      setTxState('idle');
    }
  };
  if (!snapshot)
    return (
      <main className="loading">
        <div className="brand-mark">↗</div>
        <h1>Reactive402</h1>
        <p role={error ? 'alert' : 'status'}>
          {error || 'Reading treasury state…'}
        </p>
        <button
          onClick={() => {
            void refresh();
          }}
        >
          Retry connection
        </button>
      </main>
    );
  const s = snapshot;
  const merchant = account?.toLowerCase() === s.config.merchant.toLowerCase();
  const participant =
    !!account &&
    [s.config.merchant, s.config.maker, s.config.operator].some(
      (a) => a.toLowerCase() === account.toLowerCase(),
    );
  const busy = txState === 'submitting' || txState === 'pending';
  const preferred = s.config.chains.find(
    (c) => c.chainId === s.config.preferredChainId,
  );
  const allKnown = s.balances.every((b) => b.merchant.kind === 'known');
  const total = s.balances.reduce(
    (sum, b) => sum + (b.merchant.kind === 'known' ? b.merchant.value : 0n),
    0n,
  );
  const reserved = s.balances.reduce((sum, b) => sum + b.merchantReserved, 0n);
  const stale =
    now() - s.config.fetchedAt > CONFIG_MAX_AGE_MS ||
    !Number.isFinite(s.config.fetchedAt);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#main">
          <span className="brand-mark">↗</span>
          <span>
            reactive<span className="brand-number">402</span>
            <small>MERCHANT TREASURY</small>
          </span>
        </a>
        <div className="workspace">
          <span className="workspace-icon">M</span>
          <span>
            Merchant workspace<small>USDC · testnet treasury</small>
          </span>
        </div>
        <nav aria-label="Treasury navigation">
          {pages.map((p, i) => (
            <button
              key={p}
              className={page === p ? 'nav-item selected' : 'nav-item'}
              aria-current={page === p ? 'page' : undefined}
              onClick={() => setPage(p)}
            >
              <span aria-hidden="true">{['◫', '⇄', '⌘', '◇', '↗'][i]}</span>
              {p}
              {p === 'Settlement' && s.current && <span className="nav-dot" />}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="status-dot" />
          Reactive Omni<small>Coordination on Lasna</small>
          <p>Automation continues when this dashboard is closed.</p>
          <span className="version">v0.1 · Sweep only</span>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <span className="breadcrumb">
            Workspace <span>/</span> <strong>{page}</strong>
          </span>
          <div className="topbar-actions">
            <span
              className={`badge ${s.mode === 'simulation' ? 'warning' : 'neutral'}`}
            >
              {s.mode === 'simulation'
                ? 'Local simulation'
                : 'Connected testnets'}
            </span>
            <button className="wallet-button" onClick={connect}>
              {account ? (
                <>
                  <span className="avatar" />
                  {short(account)}
                </>
              ) : (
                walletLabel
              )}
            </button>
          </div>
        </header>
        <main id="main">
          <div className="page-heading">
            <div>
              <div className="eyebrow">MULTICHAIN TREASURY</div>
              <h1>
                {page === 'Overview' ? 'Your revenue. One destination.' : page}
              </h1>
              <p>
                {page === 'Overview'
                  ? 'Accept USDC across chains. Consolidate with a fixed, transparent sweep.'
                  : 'Every balance, decision and recovery action stays explicit.'}
              </p>
            </div>
            <button
              className="quiet-button"
              onClick={() => {
                void refresh();
              }}
            >
              ↻ Refresh state
            </button>
          </div>
          {s.mode === 'simulation' && (
            <div className="mode-banner">
              <span aria-hidden="true">◈</span>
              <span>
                <strong>Simulated treasury</strong> · Fixtures and simulated
                transaction receipts. No live transactions or wallet signatures.
              </span>
            </div>
          )}
          {stale && (
            <div className="alert warning" role="alert">
              Configuration is stale. New payment exports are unavailable until
              a fresh valid read succeeds.
            </div>
          )}
          {error && (
            <div className="alert danger" role="alert">
              {error}
              <button
                className="dismiss"
                aria-label="Dismiss error"
                onClick={() => setError('')}
              >
                ×
              </button>
            </div>
          )}
          {notice && (
            <div className="alert" role="status">
              {notice}
              {tx && (
                <span className="mono">
                  {' '}
                  {short(tx.hash)} · {txState}
                </span>
              )}
            </div>
          )}
          {!account && (
            <div className="alert">
              Connect the admitted merchant wallet to create vaults and manage
              your treasury. Reading balances does not require a signature.
            </div>
          )}
          {account && !participant && (
            <div className="alert warning">
              This wallet is not an admitted participant. Treasury actions are
              read-only.
            </div>
          )}
          {page === 'Overview' && (
            <>
              <div className="stats-grid">
                <Stat
                  label="Merchant vault balance"
                  value={allKnown ? formatUsdc(total) : 'Partially unavailable'}
                  detail="Actual inventory across registered vaults"
                />
                <Stat
                  label="Reserved for settlement"
                  value={formatUsdc(reserved)}
                  detail="Owners can withdraw only free funds"
                />
                <Stat
                  label="Preferred destination"
                  value={preferred?.name ?? 'Not configured'}
                  detail={
                    s.config.paused
                      ? 'Sweep is paused · payments remain enabled'
                      : 'Sweep enabled · fixed lot policy'
                  }
                  accent
                />
              </div>
              <div className="two-column">
                <section className="panel flow-panel">
                  <PanelHeading
                    eyebrow="REBALANCING POLICY"
                    title="A clear path for every sweep"
                  />
                  <div className="flow">
                    <div>
                      <span className="flow-symbol">↗</span>
                      <small>Eligible source</small>
                      <strong>
                        {formatUsdc(s.config.gross)} <em>USDC</em>
                      </strong>
                      <span>Merchant gross lot</span>
                    </div>
                    <span className="flow-arrow">→</span>
                    <div>
                      <span className="flow-symbol destination">◎</span>
                      <small>{preferred?.name ?? 'Preferred chain'}</small>
                      <strong>
                        {formatUsdc(s.config.gross - SPREAD)} <em>USDC</em>
                      </strong>
                      <span>Merchant net proceeds</span>
                    </div>
                  </div>
                  <div className="policy-footer">
                    <span>
                      Gross maker spread{' '}
                      <strong>{formatUsdc(SPREAD)} USDC</strong>
                    </span>
                    <span>
                      Trigger threshold{' '}
                      <strong>{formatUsdc(s.config.threshold)} USDC</strong>
                    </span>
                  </div>
                </section>
                <section className="panel status-panel">
                  <PanelHeading
                    eyebrow="AUTOMATION STATUS"
                    title={
                      s.current
                        ? label(s.current.state)
                        : s.config.paused
                          ? 'Sweep paused'
                          : waitingLabel(s)
                    }
                  />
                  <p>
                    {s.current
                      ? 'One match is active. The next sweep waits for both legs and accounting confirmation.'
                      : s.config.paused
                        ? 'Existing matches and recovery can finish. Valid payment routes remain available.'
                        : 'Sources are ranked by largest eligible free balance, with ascending chain ID for ties.'}
                  </p>
                  <div className="small-data">
                    <span>Active match limit</span>
                    <strong>1 per treasury</strong>
                  </div>
                  <div className="small-data">
                    <span>Configuration revision</span>
                    <strong>#{s.config.revision.toString()}</strong>
                  </div>
                  <button
                    className="text-button"
                    onClick={() =>
                      setPage(s.current ? 'Settlement' : 'Configuration')
                    }
                  >
                    {s.current ? 'Inspect settlement' : 'Manage sweep policy'} →
                  </button>
                </section>
              </div>
              <section className="panel">
                <PanelHeading
                  eyebrow="CHAIN BALANCES"
                  title="Your connected treasury"
                  aside={`${s.config.chains.filter((c) => c.readiness === 'READY').length} of ${s.config.chains.length} ready`}
                />
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Network / readiness</th>
                        <th>Merchant USDC</th>
                        <th>Free / reserved</th>
                        <th>Maker inventory</th>
                        <th>Payments / Sweep</th>
                        <th>
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {s.config.chains.map((c, i) => {
                        const b = s.balances.find(
                          (b) => b.chainId === c.chainId,
                        );
                        return (
                          <tr key={c.chainId}>
                            <td>
                              <div className="network">
                                <span className={`chain-icon chain-${i % 3}`}>
                                  {c.name.slice(0, 1)}
                                </span>
                                <span>
                                  <strong>
                                    {c.name}
                                    {c.chainId ===
                                      s.config.preferredChainId && (
                                      <span className="preferred-tag">
                                        Preferred
                                      </span>
                                    )}
                                  </strong>
                                  <small>
                                    {c.chainId} ·{' '}
                                    <span
                                      className={`state-text ${tone(c.readiness)}`}
                                    >
                                      {label(c.readiness)}
                                    </span>
                                  </small>
                                </span>
                              </div>
                            </td>
                            <td className="money">
                              {known(b?.merchant)}
                              {b?.observedMerchant && (
                                <small>
                                  Coordinator estimate:{' '}
                                  {known(b.observedMerchant)}
                                </small>
                              )}
                            </td>
                            <td>
                              <span className="money">
                                {b?.merchant.kind === 'known'
                                  ? formatUsdc(
                                      free(
                                        b.merchant.value,
                                        b.merchantReserved,
                                      ),
                                    )
                                  : 'Unavailable'}
                              </span>
                              <small>
                                {formatUsdc(b?.merchantReserved ?? 0n)} reserved
                              </small>
                            </td>
                            <td>
                              <span className="money">{known(b?.maker)}</span>
                              {b?.observedMaker && (
                                <small>
                                  Coordinator estimate: {known(b.observedMaker)}
                                </small>
                              )}
                              <small>
                                {formatUsdc(b?.makerReserved ?? 0n)} reserved
                              </small>
                            </td>
                            <td>
                              <span
                                className={`badge ${c.acceptedForPayments && c.readiness === 'READY' ? 'positive' : 'neutral'}`}
                              >
                                {c.acceptedForPayments &&
                                c.readiness === 'READY'
                                  ? 'Accepting'
                                  : 'Not accepting'}
                              </span>
                              <small>
                                {c.enabledForSweep
                                  ? 'Sweep enabled'
                                  : 'Sweep disabled'}
                              </small>
                            </td>
                            <td>
                              {c.readiness === 'UNREGISTERED' ? (
                                <button
                                  disabled={!merchant || busy}
                                  onClick={() => {
                                    void act({
                                      kind: 'createVault',
                                      chainId: c.chainId,
                                    });
                                  }}
                                >
                                  Create vault
                                </button>
                              ) : c.readiness !== 'READY' ? (
                                <button
                                  disabled={!participant || busy}
                                  onClick={() => {
                                    void act({
                                      kind: 'reconcile',
                                      chainId: c.chainId,
                                    });
                                  }}
                                >
                                  Request report
                                </button>
                              ) : (
                                <span
                                  className="ready-check"
                                  aria-label="Ready"
                                >
                                  ✓
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="panel-note">
                  Observed balances schedule work; each router checks actual
                  free inventory before reserving. Disabling payments preserves
                  monitoring and Sweep.
                </p>
              </section>
              <section className="panel">
                <PanelHeading
                  eyebrow="OWNER WITHDRAWAL"
                  title="Move only what is free"
                />
                <Withdrawal
                  snapshot={s}
                  enabled={merchant && !busy}
                  submit={act}
                  onError={setError}
                />
              </section>
            </>
          )}
          {page === 'Settlement' && (
            <Settlement
              snapshot={s}
              authorized={participant && !busy}
              act={act}
              now={now()}
            />
          )}
          {page === 'Configuration' && (
            <section className="panel">
              <PanelHeading
                eyebrow="TREASURY POLICY"
                title="Configure with a clear boundary"
                aside={`Revision ${s.config.revision}`}
              />
              <div className="configuration-status">
                <span
                  className={`badge ${s.config.paused ? 'warning' : 'positive'}`}
                >
                  {s.config.paused ? 'Sweep paused' : 'Sweep running'}
                </span>
                <p>
                  Pause → resolve the active match → update → reconcile →
                  resume. Treasury pause does not stop valid payment routes.
                </p>
                <button
                  disabled={
                    !merchant ||
                    busy ||
                    (s.config.paused &&
                      s.config.chains.some((c) => c.readiness !== 'READY'))
                  }
                  onClick={() => {
                    void act({ kind: s.config.paused ? 'resume' : 'pause' });
                  }}
                >
                  {s.config.paused ? 'Resume sweep' : 'Pause sweep'}
                </button>
              </div>
              {s.current && (
                <div className="alert warning">
                  An unresolved match locks policy edits. Its immutable terms
                  stay in force.
                </div>
              )}
              <PolicyForm
                key={s.config.revision.toString()}
                snapshot={s}
                enabled={merchant && s.config.paused && !s.current && !busy}
                submit={act}
                onError={setError}
              />
            </section>
          )}
          {page === 'Recovery' && (
            <Recovery
              snapshot={s}
              enabled={participant && !busy}
              act={act}
              onError={setError}
            />
          )}
          {page === 'Export & history' && (
            <ExportHistory
              snapshot={s}
              adapter={adapter}
              facilitatorUrl={facilitatorUrl}
              now={now()}
            />
          )}
          <footer className="footer">
            <span>USDC stays on its chain. No bridging or minting.</span>
            <span>
              Canonical receipts & eventual funded delivery are testnet
              assumptions.
            </span>
          </footer>
        </main>
      </div>
    </div>
  );
}
function Stat({
  label: caption,
  value,
  detail,
  accent = false,
}: {
  label: string;
  value: string;
  detail: string;
  accent?: boolean;
}) {
  return (
    <section className={`stat ${accent ? 'accent' : ''}`}>
      <span>{caption}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </section>
  );
}
function PanelHeading({
  eyebrow,
  title,
  aside,
}: {
  eyebrow: string;
  title: string;
  aside?: string;
}) {
  return (
    <div className="panel-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h2>{title}</h2>
      </div>
      {aside && <span className="panel-aside">{aside}</span>}
    </div>
  );
}
function waitingLabel(s: TreasurySnapshot) {
  const inventory = s.balances.find(
    (b) => b.chainId === s.config.preferredChainId,
  );
  if (
    inventory?.maker.kind === 'known' &&
    free(inventory.maker.value, inventory.makerReserved) <
      s.config.gross - SPREAD
  )
    return 'Waiting for maker liquidity';
  if (s.config.chains.some((c) => c.readiness !== 'READY'))
    return 'Waiting for initialization';
  return 'Watching for eligible proceeds';
}
function Withdrawal({
  snapshot: s,
  enabled,
  submit,
  onError,
}: {
  snapshot: TreasurySnapshot;
  enabled: boolean;
  submit: (a: TreasuryAction) => Promise<void>;
  onError: (e: string) => void;
}) {
  const [chain, setChain] = useState(s.config.preferredChainId);
  const [amount, setAmount] = useState('');
  const [recipient, setRecipient] = useState('');
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    try {
      const value = parseUsdc(amount);
      if (!isAddress(recipient))
        throw new Error('Enter a valid recipient address.');
      const b = s.balances.find((b) => b.chainId === chain);
      if (
        !b ||
        b.merchant.kind !== 'known' ||
        value > free(b.merchant.value, b.merchantReserved)
      )
        throw new Error('Withdrawal exceeds known free balance.');
      if (value === 0n) throw new Error('Withdrawal must be positive.');
      void submit({
        kind: 'withdraw',
        chainId: chain,
        recipient,
        amount: value,
      });
    } catch (err) {
      onError(errorText(err));
    }
  };
  return (
    <form className="withdrawal-form" onSubmit={onSubmit}>
      <label>
        Withdrawal chain
        <select
          value={chain}
          onChange={(e) => setChain(Number(e.target.value))}
        >
          {s.config.chains.map((c) => (
            <option key={c.chainId} value={c.chainId}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Amount (USDC)
        <input
          inputMode="decimal"
          placeholder="0.000000"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label className="recipient-field">
        Recipient address
        <input
          placeholder="0x…"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
        />
      </label>
      <button type="submit" disabled={!enabled}>
        Withdraw free USDC
      </button>
      <p className="form-note">
        Merchant vault only. Maker funds belong to the maker. Committed
        reservations cannot be withdrawn.
      </p>
    </form>
  );
}
function PolicyForm({
  snapshot: s,
  enabled,
  submit,
  onError,
}: {
  snapshot: TreasurySnapshot;
  enabled: boolean;
  submit: (a: TreasuryAction) => Promise<void>;
  onError: (e: string) => void;
}) {
  const [gross, setGross] = useState(formatUsdc(s.config.gross));
  const [threshold, setThreshold] = useState(formatUsdc(s.config.threshold));
  const [preferred, setPreferred] = useState(s.config.preferredChainId);
  const [accepted, setAccepted] = useState(
    s.config.chains.filter((c) => c.acceptedForPayments).map((c) => c.chainId),
  );
  const [sweep, setSweep] = useState(
    s.config.chains.filter((c) => c.enabledForSweep).map((c) => c.chainId),
  );
  let net = '—';
  try {
    const amount = parseUsdc(gross);
    if (amount >= SPREAD) net = formatUsdc(amount - SPREAD);
  } catch {
    /* Preview stays unset for incomplete input; submit reports validation. */
  }
  const toggle = (ids: number[], id: number) =>
    ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    try {
      const amount = parseUsdc(gross),
        trigger = parseUsdc(threshold);
      validatePolicy(amount, trigger);
      void submit({
        kind: 'configure',
        preferredChainId: preferred,
        gross: amount,
        threshold: trigger,
        accepted,
        sweepEnabled: sweep,
      });
    } catch (err) {
      onError(errorText(err));
    }
  };
  return (
    <form onSubmit={onSubmit}>
      <fieldset disabled={!enabled}>
        <div className="form-grid">
          <label>
            Preferred chain
            <select
              value={preferred}
              onChange={(e) => setPreferred(Number(e.target.value))}
            >
              {s.config.chains.map((c) => (
                <option value={c.chainId} key={c.chainId}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Gross lot (USDC)
            <input
              aria-label="Gross lot (USDC)"
              inputMode="decimal"
              value={gross}
              onChange={(e) => setGross(e.target.value)}
            />
            <small>Minimum 5.000000 USDC</small>
          </label>
          <label>
            Sweep threshold (USDC)
            <input
              aria-label="Sweep threshold (USDC)"
              inputMode="decimal"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
            <small>At least the gross lot; reapplied after each sweep</small>
          </label>
        </div>
        <div className="net-preview">
          <span>
            Fixed gross maker spread <strong>0.050000 USDC</strong>
          </span>
          <span>
            Net to preferred merchant <strong>{net} USDC</strong>
          </span>
        </div>
        <div className="policy-chains">
          {s.config.chains.map((c) => (
            <div key={c.chainId}>
              <strong>{c.name}</strong>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={accepted.includes(c.chainId)}
                  onChange={() => setAccepted(toggle(accepted, c.chainId))}
                />
                Accept payments on {c.name}
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={sweep.includes(c.chainId)}
                  onChange={() => setSweep(toggle(sweep, c.chainId))}
                />
                Enable Sweep on {c.name}
              </label>
            </div>
          ))}
        </div>
        <button className="primary-button" type="submit">
          Save policy & require reconciliation
        </button>
      </fieldset>
      <p className="form-note">
        Payment acceptance and Sweep are independent. Existing payment
        authorizations and ordinary token transfers cannot be recalled.
      </p>
    </form>
  );
}
type Send = (action: TreasuryAction) => Promise<void>;
function Settlement({
  snapshot: s,
  authorized,
  act,
  now,
}: {
  snapshot: TreasurySnapshot;
  authorized: boolean;
  act: Send;
  now: number;
}) {
  const m = s.current;
  if (!m)
    return (
      <section className="panel">
        <h2>No active settlement</h2>
      </section>
    );
  return (
    <section className="panel">
      <h2>{label(m.state)}</h2>
      <p>
        {formatUsdc(m.terms.gross)} gross USDC · {formatUsdc(m.terms.net)} net
        USDC
      </p>
      {m.decision === 'COMMIT' && (
        <p>
          Commit is irrevocable. Unpaid reservations remain locked until
          delivery or claim.
        </p>
      )}
      {(['source', 'destination'] as const).map((leg) => (
        <div key={leg}>
          <strong>{leg === 'source' ? 'Source' : 'Preferred'} leg</strong> ·{' '}
          {label(m[leg])}{' '}
          {m[leg] === 'COMMITTED_UNPAID' && (
            <button
              disabled={!authorized}
              onClick={() =>
                void act({
                  kind: 'claim',
                  chainId: Number(
                    leg === 'source'
                      ? m.terms.sourceChainId
                      : m.terms.destinationChainId,
                  ),
                  matchId: m.id,
                })
              }
            >
              Claim {leg === 'source' ? 'source' : 'preferred'} entitlement
            </button>
          )}
        </div>
      ))}
      {m.decision !== 'NONE' && (
        <button
          disabled={!authorized}
          onClick={() => void act({ kind: 'retryDecision' })}
        >
          Retry decision delivery
        </button>
      )}
      {m.decision === 'NONE' &&
        BigInt(Math.floor(now / 1000)) >= m.terms.deadline && (
          <button
            disabled={!authorized}
            onClick={() => void act({ kind: 'expire' })}
          >
            Expire prepare
          </button>
        )}
      <button
        disabled={!authorized}
        onClick={() => void act({ kind: 'requestStatus' })}
      >
        Request status
      </button>
    </section>
  );
}
function Recovery({
  snapshot: s,
  enabled,
  act,
}: {
  snapshot: TreasurySnapshot;
  enabled: boolean;
  act: Send;
  onError: (message: string) => void;
}) {
  return (
    <section className="panel">
      <h2>Restore delivery</h2>
      {s.config.chains.map((c) => {
        const b = s.balances.find((b) => b.chainId === c.chainId);
        return (
          <p key={c.chainId}>
            {c.name} · Native {known(b?.native, true)} · Reserve{' '}
            {known(b?.feeReserve, true)} · Debt {known(b?.debt, true)}{' '}
            <button
              disabled={
                !enabled || b?.debt.kind !== 'known' || b.debt.value === 0n
              }
              onClick={() =>
                void act({ kind: 'coverDebt', chainId: c.chainId })
              }
            >
              Clear debt on {c.name}
            </button>
          </p>
        );
      })}
      <h2>Recover a local payout</h2>
      <p>Claim a committed unpaid entitlement from Settlement.</p>
      <h2>Recover accounting</h2>
      {s.config.chains.map((c) => (
        <button
          key={c.chainId}
          disabled={!enabled}
          onClick={() => void act({ kind: 'reconcile', chainId: c.chainId })}
        >
          Reconcile {c.name}
        </button>
      ))}
    </section>
  );
}
function ExportHistory({
  snapshot: s,
  facilitatorUrl,
  now,
}: {
  snapshot: TreasurySnapshot;
  adapter: TreasuryAdapter;
  facilitatorUrl: string;
  now: number;
}) {
  const [copied, setCopied] = useState(false);
  let payment;
  try {
    payment = JSON.stringify(
      {
        revision: s.config.revision.toString(),
        fetchedAt: s.config.fetchedAt,
        accepts: paymentOptions(s.config, now),
        facilitatorUrl,
      },
      null,
      2,
    );
  } catch {
    return <p role="alert">Configuration stale or unavailable</p>;
  }
  return (
    <section className="panel">
      <h2>Payment configuration</h2>
      <textarea aria-label="Payment configuration" readOnly value={payment} />
      <button
        onClick={() =>
          void navigator.clipboard
            .writeText(payment)
            .then(() => setCopied(true))
        }
      >
        {copied ? 'Copied configuration' : 'Copy payment configuration'}
      </button>
      <h2>Recent matches</h2>
      {s.history.map((m) => (
        <p key={m.id}>
          {label(m.state)} · {formatUsdc(m.terms.net)} net USDC
        </p>
      ))}
    </section>
  );
}
