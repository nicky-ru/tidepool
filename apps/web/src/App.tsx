import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
  type FormEvent,
} from 'react';
import { formatEther, isAddress } from 'viem';
import {
  CONFIG_MAX_AGE_MS,
  SPREAD,
  formatUsdc,
  parseUsdc,
  paymentOptions,
  validatePolicy,
  type Address,
  type ChainBalances,
  type Observed,
  type TreasuryAction,
  type TreasuryAdapter,
  type TreasurySnapshot,
  type TransactionRef,
} from '@reactive402/shared';

import { ArrowRight, ArrowUpRight, CircleCheck, Info, X } from 'lucide-react';
import { AppSidebar, type Page } from '@/components/app-sidebar';
import { SiteHeader } from '@/components/site-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';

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
function vaultReservation(
  mode: TreasurySnapshot['mode'],
  balance: ChainBalances | undefined,
  owner: 'merchant' | 'maker',
): Observed<bigint> | undefined {
  if (!balance) return undefined;
  const actual =
    owner === 'merchant'
      ? balance.actualMerchantReserved
      : balance.actualMakerReserved;
  if (actual || mode === 'live') return actual;
  return {
    kind: 'known',
    value:
      owner === 'merchant' ? balance.merchantReserved : balance.makerReserved,
  };
}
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
  environmentLabel?: string;
  headerTools?: ReactNode;
  facilitatorUrl?: string;
  now?: () => number;
}

export function Dashboard({
  adapter,
  account,
  connect,
  walletLabel = 'Connect wallet',
  environmentLabel,
  headerTools,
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
        {headerTools && <div className="preview">{headerTools}</div>}
        <div className="brand-mark">
          <ArrowUpRight aria-hidden="true" />
        </div>
        <h1>Reactive402</h1>
        <p role={error ? 'alert' : 'status'}>
          {error || 'Reading treasury state…'}
        </p>
        <Button
          onClick={() => {
            void refresh();
          }}
        >
          Retry connection
        </Button>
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
  const reservations = s.balances.map((b) =>
    vaultReservation(s.mode, b, 'merchant'),
  );
  const reserved = reservations.every((r) => r?.kind === 'known')
    ? formatUsdc(
        reservations.reduce(
          (sum, r) => sum + (r?.kind === 'known' ? r.value : 0n),
          0n,
        ),
      )
    : 'Partially unavailable';
  const stale =
    now() - s.config.fetchedAt > CONFIG_MAX_AGE_MS ||
    !Number.isFinite(s.config.fetchedAt);
  return (
    <SidebarProvider>
      <AppSidebar
        page={page}
        onNavigate={setPage}
        activeSettlement={!!s.current}
      />
      <SidebarInset id="main" tabIndex={-1} className="min-w-0">
        <SiteHeader
          page={page}
          environment={
            environmentLabel ??
            (s.mode === 'simulation'
              ? 'Local simulation'
              : 'Connected testnets')
          }
          simulation={s.mode === 'simulation'}
          wallet={account ? short(account) : walletLabel}
          onConnect={connect}
          onRefresh={() => {
            void refresh();
          }}
          tools={headerTools}
        />
        <div className="dashboard-content">
          <div className="page-heading">
            <h1>{page === 'Overview' ? 'Treasury overview' : page}</h1>
            {page === 'Overview' && (
              <p>
                Monitor USDC across chains and sweep proceeds to your preferred
                vault.
              </p>
            )}
          </div>
          {s.mode === 'simulation' && (
            <div className="mode-banner">
              <Info aria-hidden="true" />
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
              <Button
                variant="ghost"
                size="icon-sm"
                className="dismiss"
                aria-label="Dismiss error"
                onClick={() => setError('')}
              >
                <X aria-hidden="true" />
              </Button>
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
                  label="Merchant vault balance (USDC)"
                  value={allKnown ? formatUsdc(total) : 'Partially unavailable'}
                  detail="Actual inventory across registered vaults"
                />
                <Stat
                  label="Reserved for settlement (USDC)"
                  value={reserved}
                  detail="Locked in merchant vaults"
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
                <Card className="panel flow-panel">
                  <PanelHeading title="Sweep policy" />
                  <div className="flow">
                    <div>
                      <ArrowUpRight
                        className="flow-symbol"
                        aria-hidden="true"
                      />
                      <small>Eligible source</small>
                      <strong>
                        {formatUsdc(s.config.gross)} <em>USDC</em>
                      </strong>
                      <span>Merchant gross lot</span>
                    </div>
                    <ArrowRight className="flow-arrow" aria-hidden="true" />
                    <div>
                      <CircleCheck
                        className="flow-symbol destination"
                        aria-hidden="true"
                      />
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
                </Card>
                <Card className="panel status-panel">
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
                  <Button
                    variant="link"
                    className="text-button"
                    onClick={() =>
                      setPage(s.current ? 'Settlement' : 'Configuration')
                    }
                  >
                    {s.current ? 'Inspect settlement' : 'Manage sweep policy'}{' '}
                    <ArrowRight aria-hidden="true" />
                  </Button>
                </Card>
              </div>
              <Card className="panel">
                <PanelHeading
                  title="Chain balances"
                  aside={`${s.config.chains.filter((c) => c.readiness === 'READY').length} of ${s.config.chains.length} ready`}
                />
                <Table aria-label="Chain balances" className="balances-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Network / readiness</TableHead>
                      <TableHead>Merchant USDC</TableHead>
                      <TableHead>Free / reserved</TableHead>
                      <TableHead>Maker inventory</TableHead>
                      <TableHead>Payments / Sweep</TableHead>
                      <TableHead>
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.config.chains.map((c) => {
                      const b = s.balances.find((b) => b.chainId === c.chainId);
                      const merchantLock = vaultReservation(
                        s.mode,
                        b,
                        'merchant',
                      );
                      const makerLock = vaultReservation(s.mode, b, 'maker');
                      return (
                        <TableRow key={c.chainId}>
                          <TableCell>
                            <div className="network">
                              <span className="chain-icon">
                                {c.name.slice(0, 1)}
                              </span>
                              <span>
                                <strong>
                                  {c.name}
                                  {c.chainId === s.config.preferredChainId && (
                                    <Badge
                                      variant="secondary"
                                      className="preferred-tag"
                                    >
                                      Preferred
                                    </Badge>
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
                          </TableCell>
                          <TableCell className="money">
                            {known(b?.merchant)}
                            {b?.observedMerchant && (
                              <small>
                                Coordinator estimate:{' '}
                                {known(b.observedMerchant)}
                              </small>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="money">
                              {b?.merchant.kind === 'known' &&
                              merchantLock?.kind === 'known'
                                ? formatUsdc(
                                    free(b.merchant.value, merchantLock.value),
                                  )
                                : 'Unavailable'}
                            </span>
                            <small>{known(merchantLock)} reserved</small>
                          </TableCell>
                          <TableCell>
                            <span className="money">{known(b?.maker)}</span>
                            {b?.observedMaker && (
                              <small>
                                Coordinator estimate: {known(b.observedMaker)}
                              </small>
                            )}
                            <small>{known(makerLock)} reserved</small>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              className={
                                c.acceptedForPayments && c.readiness === 'READY'
                                  ? 'text-primary'
                                  : 'text-muted-foreground'
                              }
                            >
                              {c.acceptedForPayments && c.readiness === 'READY'
                                ? 'Accepting'
                                : 'Not accepting'}
                            </Badge>
                            <small>
                              {c.enabledForSweep
                                ? 'Sweep enabled'
                                : 'Sweep disabled'}
                            </small>
                          </TableCell>
                          <TableCell>
                            {c.readiness === 'UNREGISTERED' ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!merchant || busy}
                                onClick={() => {
                                  void act({
                                    kind: 'createVault',
                                    chainId: c.chainId,
                                  });
                                }}
                              >
                                Create vault
                              </Button>
                            ) : c.readiness !== 'READY' ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!participant || busy}
                                onClick={() => {
                                  void act({
                                    kind: 'reconcile',
                                    chainId: c.chainId,
                                  });
                                }}
                              >
                                Request report
                              </Button>
                            ) : (
                              <span className="ready-check" aria-label="Ready">
                                <CircleCheck aria-hidden="true" />
                              </span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                <p className="panel-note">
                  Observed balances schedule work; each router checks actual
                  free inventory before reserving. Disabling payments preserves
                  monitoring and Sweep.
                </p>
              </Card>
              <Card className="panel">
                <PanelHeading title="Withdraw available USDC" />
                <Withdrawal
                  snapshot={s}
                  enabled={merchant && !busy}
                  submit={act}
                  onError={setError}
                />
              </Card>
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
            <Card className="panel">
              <PanelHeading
                title="Sweep settings"
                aside={`Revision ${s.config.revision}`}
              />
              <div className="configuration-status">
                <Badge
                  variant="outline"
                  className={
                    s.config.paused
                      ? 'text-[color:var(--warning)]'
                      : 'text-primary'
                  }
                >
                  {s.config.paused ? 'Sweep paused' : 'Sweep running'}
                </Badge>
                <p>
                  Pause → resolve the active match → update → reconcile →
                  resume. Treasury pause does not stop valid payment routes.
                </p>
                <Button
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
                </Button>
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
            </Card>
          )}
          {page === 'Recovery' && (
            <Recovery snapshot={s} enabled={participant && !busy} act={act} />
          )}
          {page === 'Export & history' && (
            <ExportHistory
              snapshot={s}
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
        </div>
      </SidebarInset>
    </SidebarProvider>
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
    <Card className={`stat ${accent ? 'accent' : ''}`}>
      <span>{caption}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </Card>
  );
}
function PanelHeading({
  eyebrow,
  title,
  aside,
}: {
  eyebrow?: string;
  title: string;
  aside?: string;
}) {
  return (
    <div className="panel-heading">
      <div>
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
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
  const reservation = vaultReservation(s.mode, inventory, 'maker');
  if (
    inventory?.maker.kind === 'known' &&
    reservation?.kind === 'known' &&
    free(inventory.maker.value, reservation.value) < s.config.gross - SPREAD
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
      const reservation = vaultReservation(s.mode, b, 'merchant');
      if (
        b?.merchant.kind !== 'known' ||
        reservation?.kind !== 'known' ||
        value > free(b.merchant.value, reservation.value)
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
        <NativeSelect
          value={chain}
          onChange={(e) => setChain(Number(e.target.value))}
        >
          {s.config.chains.map((c) => (
            <option key={c.chainId} value={c.chainId}>
              {c.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label>
        Amount (USDC)
        <Input
          inputMode="decimal"
          placeholder="0.000000"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label className="recipient-field">
        Recipient address
        <Input
          placeholder="0x…"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
        />
      </label>
      <Button type="submit" disabled={!enabled}>
        Withdraw free USDC
      </Button>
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
            <NativeSelect
              value={preferred}
              onChange={(e) => setPreferred(Number(e.target.value))}
            >
              {s.config.chains.map((c) => (
                <option value={c.chainId} key={c.chainId}>
                  {c.name}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label>
            Gross lot (USDC)
            <Input
              aria-label="Gross lot (USDC)"
              inputMode="decimal"
              value={gross}
              onChange={(e) => setGross(e.target.value)}
            />
            <small>Minimum 5.000000 USDC</small>
          </label>
          <label>
            Sweep threshold (USDC)
            <Input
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
        <Button className="primary-button" type="submit">
          Save policy & require reconciliation
        </Button>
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
      <Card className="panel">
        <h2>No active settlement</h2>
      </Card>
    );
  return (
    <Card className="panel settlement-panel">
      <h2 className="capitalize">{label(m.state)}</h2>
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
        <div key={leg} className="settlement-leg">
          <strong>{leg === 'source' ? 'Source' : 'Preferred'} leg</strong> ·{' '}
          {label(m[leg])}{' '}
          {m[leg] === 'COMMITTED_UNPAID' && (
            <Button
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
            </Button>
          )}
        </div>
      ))}
      <div className="action-row">
        {m.decision !== 'NONE' && (
          <Button
            disabled={!authorized}
            onClick={() => void act({ kind: 'retryDecision' })}
          >
            Retry decision delivery
          </Button>
        )}
        {m.decision === 'NONE' &&
          BigInt(Math.floor(now / 1000)) >= m.terms.deadline && (
            <Button
              variant="outline"
              disabled={!authorized}
              onClick={() => void act({ kind: 'expire' })}
            >
              Expire prepare
            </Button>
          )}
        <Button
          variant="outline"
          disabled={!authorized}
          onClick={() => void act({ kind: 'requestStatus' })}
        >
          Request status
        </Button>
      </div>
    </Card>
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
}) {
  return (
    <>
      <Card className="panel">
        <h2>Restore delivery</h2>
        <p>
          Check native balances, fee reserves, and outstanding debt across
          routers.
        </p>
        <Table aria-label="Router funding" className="balances-table">
          <TableHeader>
            <TableRow>
              <TableHead>Network</TableHead>
              <TableHead>Native balance</TableHead>
              <TableHead>Fee reserve</TableHead>
              <TableHead>Debt</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {s.config.chains.map((c) => {
              const b = s.balances.find((b) => b.chainId === c.chainId);
              return (
                <TableRow key={c.chainId}>
                  <TableCell className="font-medium">{c.name}</TableCell>
                  <TableCell className="money">
                    {known(b?.native, true)}
                  </TableCell>
                  <TableCell className="money">
                    {known(b?.feeReserve, true)}
                  </TableCell>
                  <TableCell className="money">
                    {known(b?.debt, true)}
                  </TableCell>
                  <TableCell>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        !enabled ||
                        b?.debt.kind !== 'known' ||
                        b.debt.value === 0n
                      }
                      onClick={() =>
                        void act({ kind: 'coverDebt', chainId: c.chainId })
                      }
                    >
                      Clear debt on {c.name}
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>
      <Card className="panel">
        <h2>Recover a local payout</h2>
        <p>Claim a committed unpaid entitlement from Settlement.</p>
      </Card>
      <Card className="panel">
        <h2>Recover accounting</h2>
        <p>Request an authenticated balance report for the affected chain.</p>
        <div className="action-row">
          {s.config.chains.map((c) => (
            <Button
              key={c.chainId}
              variant="outline"
              disabled={!enabled}
              onClick={() =>
                void act({ kind: 'reconcile', chainId: c.chainId })
              }
            >
              Reconcile {c.name}
            </Button>
          ))}
        </div>
      </Card>
    </>
  );
}

function ExportHistory({
  snapshot: s,
  facilitatorUrl,
  now,
}: {
  snapshot: TreasurySnapshot;
  facilitatorUrl: string;
  now: number;
}) {
  const [copied, setCopied] = useState<string>();
  const [copyError, setCopyError] = useState<string>();
  let payment: string | undefined;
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
    // A fresh, valid configuration is required for export.
  }
  const copy = async (configuration: string) => {
    setCopyError(undefined);
    try {
      await navigator.clipboard.writeText(configuration);
      setCopied(configuration);
    } catch {
      setCopied(undefined);
      setCopyError(configuration);
    }
  };
  return (
    <>
      <Card className="panel">
        <h2>Payment configuration</h2>
        {payment === undefined ? (
          <p role="alert">Configuration stale or unavailable</p>
        ) : (
          <>
            <Textarea
              aria-label="Payment configuration"
              readOnly
              value={payment}
            />
            <div className="action-row">
              <Button onClick={() => void copy(payment)}>
                {copied === payment
                  ? 'Copied configuration'
                  : 'Copy payment configuration'}
              </Button>
              {copyError === payment && (
                <p role="alert">
                  Clipboard unavailable. Select and copy the configuration
                  manually.
                </p>
              )}
            </div>
          </>
        )}
      </Card>
      <Card className="panel">
        <h2>Recent matches</h2>
        {s.historyStatus && s.historyStatus.kind !== 'known' ? (
          <p>{s.historyStatus.reason}</p>
        ) : s.history.length === 0 ? (
          <p>No recent matches</p>
        ) : (
          s.history.map((m) => (
            <div className="history-row" key={m.id}>
              <span>
                {label(m.state)} · {formatUsdc(m.terms.net)} net USDC
              </span>
              <small className="mono">{short(m.id)}</small>
            </div>
          ))
        )}
      </Card>
    </>
  );
}
