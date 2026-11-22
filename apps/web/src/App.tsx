import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
} from 'react';
import { formatEther, isAddressEqual, zeroAddress, type Chain } from 'viem';
import {
  CONFIG_MAX_AGE_MS,
  SPREAD,
  formatUsdc,
  parseUsdc,
  paymentOptions,
  validatePolicy,
  type Address,
  type ChainConfig,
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
import { Recovery } from './Recovery.js';
import { Deposit, Withdrawal } from './VaultForms.js';
import {
  errorText,
  ExplorerReference,
  free,
  GasFaucet,
  known,
  short,
  vaultReservation,
  type Send,
} from './dashboard-details.js';

const tone = (value: string) =>
  ['READY', 'PAID', 'COMPLETED'].includes(value)
    ? 'positive'
    : ['REJECTED', 'NEEDS_RECONCILIATION', 'COMMITTED_UNPAID'].includes(value)
      ? 'warning'
      : 'neutral';
const label = (value: string) => value.replaceAll('_', ' ').toLowerCase();
type ReceiptState =
  'idle' | 'submitting' | 'pending' | 'confirmed' | 'reverted' | 'unavailable';
export interface DashboardProps {
  adapter: TreasuryAdapter;
  account: Address | undefined;
  connect: () => void;
  walletLabel?: string;
  environmentLabel?: string;
  headerTools?: ReactNode;
  facilitatorUrl?: string;
  networks?: ReadonlyMap<number, Chain>;
  walletError?: string;
  paymentMetadata?: ReadonlyMap<
    number,
    Pick<ChainConfig, 'tokenName' | 'tokenVersion'>
  > | null;
  now?: () => number;
}

export function Dashboard({
  adapter,
  account,
  connect,
  walletLabel = 'Connect wallet',
  environmentLabel,
  headerTools,
  facilitatorUrl = 'http://127.0.0.1:3002',
  networks,
  walletError,
  paymentMetadata,
  now = Date.now,
}: DashboardProps) {
  const [snapshot, setSnapshot] = useState<TreasurySnapshot | null>(null);
  const [page, setPage] = useState<Page>('Overview');
  const [error, setError] = useState('');
  const [pendingAction, setPendingAction] = useState<{
    action: TreasuryAction;
    tx: TransactionRef;
  } | null>(null);
  const [txState, setTxState] = useState<ReceiptState>('idle');
  const submitting = useRef(false);
  const reads = useRef({ revision: 0 });
  const refresh = useCallback(async () => {
    const state = reads.current;
    const revision = ++state.revision;
    try {
      const next = await adapter.read();
      if (revision === state.revision) setSnapshot(next);
    } catch (e) {
      if (revision === state.revision) setError(errorText(e));
    }
  }, [adapter]);
  useEffect(() => {
    const state = reads.current;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (active) timer = setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      active = false;
      state.revision++;
      clearTimeout(timer);
    };
  }, [account, refresh]);
  useEffect(() => {
    if (!pendingAction) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const state = await adapter
        .receipt(pendingAction.tx)
        .catch(() => 'unavailable' as const);
      if (!active) return;
      setTxState(state);
      if (state === 'confirmed' || state === 'reverted') {
        void refresh();
      } else {
        timer = setTimeout(() => void poll(), 2000);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [adapter, pendingAction, refresh]);
  const act = async (action: TreasuryAction) => {
    if (!account) {
      setError('Connect the admitted wallet first.');
      return;
    }
    if (
      submitting.current ||
      txState === 'pending' ||
      txState === 'unavailable'
    )
      return;
    submitting.current = true;
    setError('');
    setPendingAction(null);
    setTxState('submitting');
    try {
      const tx = await adapter.submit(action, account);
      setPendingAction({ action, tx });
      setTxState('pending');
    } catch (e) {
      setError(errorText(e));
      setTxState('idle');
    } finally {
      submitting.current = false;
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
  const merchant = !!account && isAddressEqual(account, s.config.merchant);
  const maker = !!account && isAddressEqual(account, s.config.maker);
  const operator = !!account && isAddressEqual(account, s.config.operator);
  const owner = merchant ? 'merchant' : maker ? 'maker' : undefined;
  const participant = merchant || maker || operator;
  const busy =
    txState === 'submitting' ||
    txState === 'pending' ||
    txState === 'unavailable';
  const walletBalancesCurrent =
    !!account && !!s.walletAccount && isAddressEqual(account, s.walletAccount);
  const lasnaGas = walletBalancesCurrent
    ? s.coordinatorFunding?.walletNative
    : undefined;
  const lasnaCurrency =
    networks?.get(s.config.coordinatorChainId)?.nativeCurrency.symbol ??
    'lREACT';
  const needsLasnaGas = lasnaGas?.kind === 'known' && lasnaGas.value === 0n;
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
          {walletError && (
            <div className="alert danger" role="alert">
              {walletError}
            </div>
          )}
          {txState === 'submitting' && (
            <div className="alert" role="status">
              Review the transaction in your wallet.
            </div>
          )}
          {pendingAction && txState !== 'submitting' && (
            <ActionReceipt
              {...pendingAction}
              state={txState}
              snapshot={s}
              networks={networks}
            />
          )}
          {!account && (
            <div className="alert">
              Connect an admitted operator, merchant, or maker wallet to manage
              the treasury.
            </div>
          )}
          {participant && s.mode === 'live' && (
            <div className="action-row" role="group" aria-label="Wallet roles">
              {operator && <Badge variant="outline">Operator</Badge>}
              {merchant && <Badge variant="outline">Merchant</Badge>}
              {maker && <Badge variant="outline">Maker</Badge>}
              {networks?.has(s.config.coordinatorChainId) && (
                <small>
                  Lasna wallet gas {known(lasnaGas, lasnaCurrency)}
                  {needsLasnaGas && (
                    <>
                      {' '}
                      · <GasFaucet chainId={s.config.coordinatorChainId} />
                    </>
                  )}
                </small>
              )}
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
                  detail="Actual inventory across deployed vaults"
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
                      ? 'Sweep is paused'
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
                      {s.mode === 'live' && account && networks && (
                        <TableHead>Connected wallet</TableHead>
                      )}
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
                      const localVault =
                        owner === 'merchant' ? c.merchantVault : c.makerVault;
                      const canCreate =
                        !!owner &&
                        (s.mode === 'simulation'
                          ? c.readiness === 'UNREGISTERED'
                          : localVault === zeroAddress &&
                            b?.[owner].kind === 'pending');
                      const canRegister =
                        operator &&
                        s.config.paused &&
                        !s.current &&
                        c.merchantVault !== zeroAddress &&
                        c.makerVault !== zeroAddress;
                      const walletUsdc = walletBalancesCurrent
                        ? b?.walletUsdc
                        : undefined;
                      const walletGas = walletBalancesCurrent
                        ? b?.walletNative
                        : undefined;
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
                                {s.mode === 'live' && (
                                  <small>
                                    Router{' '}
                                    <ExplorerReference
                                      explorer={c.explorer}
                                      path="address"
                                      value={c.router}
                                    />
                                  </small>
                                )}
                                {c.readiness === 'SUBSCRIBING' ||
                                c.readiness === 'INITIALIZING' ? (
                                  <small>
                                    Waiting for authenticated snapshots
                                  </small>
                                ) : null}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="money">
                            {known(b?.merchant)}
                            {s.mode === 'live' &&
                              c.merchantVault !== zeroAddress && (
                                <small>
                                  Vault{' '}
                                  <ExplorerReference
                                    explorer={c.explorer}
                                    path="address"
                                    value={c.merchantVault}
                                  />
                                </small>
                              )}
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
                            {s.mode === 'live' &&
                              c.makerVault !== zeroAddress && (
                                <small>
                                  Vault{' '}
                                  <ExplorerReference
                                    explorer={c.explorer}
                                    path="address"
                                    value={c.makerVault}
                                  />
                                </small>
                              )}
                            {b?.observedMaker && (
                              <small>
                                Coordinator estimate: {known(b.observedMaker)}
                              </small>
                            )}
                            <small>{known(makerLock)} reserved</small>
                            {s.mode === 'live' &&
                              b?.maker.kind === 'known' &&
                              makerLock?.kind === 'known' && (
                                <small>
                                  {formatUsdc(
                                    free(b.maker.value, makerLock.value),
                                  )}{' '}
                                  free
                                </small>
                              )}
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
                          {s.mode === 'live' && account && networks && (
                            <TableCell>
                              <span className="money">
                                {known(walletUsdc)} USDC
                              </span>
                              <small>
                                Gas{' '}
                                {known(
                                  walletGas,
                                  networks.get(c.chainId)?.nativeCurrency
                                    .symbol ?? 'ETH',
                                )}
                              </small>
                              {walletGas?.kind === 'known' &&
                                walletGas.value === 0n && (
                                  <small className="warning">
                                    Gas required ·{' '}
                                    <GasFaucet chainId={c.chainId} />
                                  </small>
                                )}
                            </TableCell>
                          )}
                          <TableCell>
                            {canCreate ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={
                                  busy ||
                                  (walletGas?.kind === 'known' &&
                                    walletGas.value === 0n)
                                }
                                onClick={() => {
                                  void act({
                                    kind: 'createVault',
                                    chainId: c.chainId,
                                  });
                                }}
                              >
                                Create vault
                              </Button>
                            ) : c.readiness === 'UNREGISTERED' ? (
                              operator ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={
                                      !canRegister || busy || needsLasnaGas
                                    }
                                    onClick={() =>
                                      void act({
                                        kind: 'registerChain',
                                        chainId: c.chainId,
                                      })
                                    }
                                  >
                                    Register chain
                                  </Button>
                                  {!canRegister && (
                                    <small>
                                      Create both vaults and pause Sweep before
                                      registration
                                    </small>
                                  )}
                                </>
                              ) : (
                                <small>
                                  {owner && localVault !== zeroAddress
                                    ? 'Vault created'
                                    : 'Awaiting registration'}
                                </small>
                              )
                            ) : c.readiness !== 'READY' ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!participant || busy || needsLasnaGas}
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
              {owner && s.mode === 'live' && (
                <Card className="panel">
                  <PanelHeading title="Deposit USDC" />
                  <Deposit
                    key={account}
                    snapshot={s}
                    enabled={!busy}
                    owner={owner}
                    walletBalancesCurrent={walletBalancesCurrent}
                    submit={act}
                    onError={setError}
                  />
                </Card>
              )}
              <Card className="panel">
                <PanelHeading title="Withdraw available USDC" />
                <Withdrawal
                  key={account}
                  snapshot={s}
                  owner={owner ?? 'merchant'}
                  enabled={!!owner && !busy}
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
                    needsLasnaGas ||
                    (s.config.paused &&
                      (s.config.revision === 0n ||
                        s.config.preferredChainId === 0 ||
                        s.config.chains.some(
                          (c) =>
                            c.readiness !== 'READY' &&
                            (c.acceptedForPayments ||
                              c.enabledForSweep ||
                              c.chainId === s.config.preferredChainId),
                        )))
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
                enabled={
                  merchant &&
                  s.config.paused &&
                  !s.current &&
                  !busy &&
                  !needsLasnaGas
                }
                submit={act}
                onError={setError}
              />
            </Card>
          )}
          {page === 'Recovery' && (
            <Recovery
              snapshot={s}
              networks={networks}
              walletBalancesCurrent={walletBalancesCurrent}
              enabled={participant && !busy && !needsLasnaGas}
              canFund={
                (s.mode === 'simulation' ? participant : operator) && !busy
              }
              act={act}
              onError={setError}
            />
          )}
          {page === 'Export & history' && (
            <ExportHistory
              snapshot={s}
              facilitatorUrl={facilitatorUrl}
              paymentMetadata={paymentMetadata}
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
  if (
    s.config.chains.some(
      (c) =>
        c.readiness !== 'READY' &&
        (c.enabledForSweep || c.chainId === s.config.preferredChainId),
    )
  )
    return 'Waiting for initialization';
  return 'Watching for eligible proceeds';
}

function ActionReceipt({
  action,
  tx,
  state,
  snapshot,
  networks,
}: {
  action: TreasuryAction;
  tx: TransactionRef;
  state: ReceiptState;
  snapshot: TreasurySnapshot;
  networks: ReadonlyMap<number, Chain> | undefined;
}) {
  const network = networks?.get(tx.chainId);
  const chain = snapshot.config.chains.find((c) => c.chainId === tx.chainId);
  const funding = action.kind === 'fundFees' || action.kind === 'coverDebt';
  const status =
    state === 'confirmed'
      ? 'Transaction confirmed'
      : state === 'reverted'
        ? 'Transaction reverted'
        : state === 'unavailable'
          ? 'Receipt temporarily unavailable. Checking again.'
          : 'Transaction submitted. Awaiting receipt.';
  return (
    <div className="alert receipt" role="status">
      <strong>{status}</strong>
      <span>{network?.name ?? chain?.name ?? `Chain ${tx.chainId}`}</span>
      {funding && tx.target && (
        <span>
          Target{' '}
          <ExplorerReference
            explorer={network?.blockExplorers?.default.url ?? chain?.explorer}
            path="address"
            value={tx.target}
          />
        </span>
      )}
      {funding && tx.amount !== undefined && (
        <span>
          {action.kind === 'coverDebt' && 'Debt before signing '}
          {formatEther(tx.amount)} {network?.nativeCurrency.symbol ?? 'ETH'}
        </span>
      )}
      <span>
        Receipt{' '}
        <ExplorerReference
          explorer={network?.blockExplorers?.default.url ?? chain?.explorer}
          path="tx"
          value={tx.hash}
        />
      </span>
      {state === 'confirmed' &&
        action.kind === 'registerChain' &&
        snapshot.config.chains.find((c) => c.chainId === action.chainId)
          ?.readiness !== 'READY' && (
          <span>Lasna is waiting for the chain’s authenticated snapshots.</span>
        )}
    </div>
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
  const chains = s.config.chains.filter(
    (c) => s.mode === 'simulation' || c.readiness !== 'UNREGISTERED',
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
      if (!chains.some((c) => c.chainId === preferred))
        throw new Error('Select a registered preferred chain.');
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
      {chains.length === 0 && (
        <p>Register a chain on Lasna to configure Sweep.</p>
      )}
      <fieldset disabled={!enabled || chains.length === 0}>
        <div className="form-grid">
          <label>
            Preferred chain
            <NativeSelect
              value={preferred}
              onChange={(e) => setPreferred(Number(e.target.value))}
            >
              {preferred === 0 && (
                <option value={0} disabled>
                  Select a registered chain
                </option>
              )}
              {chains.map((c) => (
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
          {chains.map((c) => (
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
function ExportHistory({
  snapshot: s,
  facilitatorUrl,
  paymentMetadata,
  now,
}: {
  snapshot: TreasurySnapshot;
  facilitatorUrl: string;
  paymentMetadata: DashboardProps['paymentMetadata'];
  now: number;
}) {
  const [copied, setCopied] = useState<string>();
  const [copyError, setCopyError] = useState<string>();
  let payment: string | undefined;
  try {
    if (paymentMetadata === null) throw new Error('Token metadata pending');
    const config = paymentMetadata
      ? {
          ...s.config,
          chains: s.config.chains.map((c) => ({
            ...c,
            ...paymentMetadata.get(c.chainId),
          })),
        }
      : s.config;
    payment = JSON.stringify(
      {
        revision: config.revision.toString(),
        fetchedAt: config.fetchedAt,
        accepts: paymentOptions(config, now),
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
        {paymentMetadata === null ? (
          <p role="status">
            Payment export requires verified USDC signing metadata.
          </p>
        ) : payment === undefined ? (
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
