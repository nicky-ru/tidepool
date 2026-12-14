import {
  Activity,
  ArrowUpRight,
  Droplets,
  LayoutGrid,
  RefreshCw,
  Shield,
  Wallet,
} from 'lucide-react';
import { parsePooledDeployment } from '@reactive402/shared/pooled';
import { isHash } from 'viem';
import { IntentPage } from './IntentPage.js';
import { Operator } from './Operator.js';
import { Liquidity, PoolDetail, Pools } from './PoolPages.js';
import { SweepFlowPage } from './SweepFlowGraph.js';
import { Treasury } from './Treasury.js';
import { readTreasuryView } from './treasury-rpc.js';
import {
  api,
  chainName,
  fresh,
  readInterval,
  short,
  useRead,
  useWallet,
  when,
} from './local.js';
import { Brand, Notice, PageHead, StateStrip } from './ui.js';
import './pooled.css';

export default function PooledApp() {
  const segments = window.location.pathname.split('/').filter(Boolean);
  const [entry, scope, id, operatorId] = segments;
  const operator = entry === 'operator' && scope === 'v02';
  const wallet = useWallet();
  const config = useRead(
    'deployment',
    async () => {
      const response = await fetch(api + '/deployment', { cache: 'no-store' });
      if (!response.ok) throw new Error('Pooled deployment is unavailable.');
      return parsePooledDeployment(await response.text());
    },
    0,
  );
  const deployment = config.value;
  const poolDetail =
    entry === 'pools' && !!scope && scope === deployment?.pool.poolId;
  const needsTreasury =
    operator ||
    poolDetail ||
    entry === 'flow' ||
    (entry === 'treasury' &&
      scope !== 'vaults' &&
      scope !== 'withdraw' &&
      scope !== 'receipts');
  const treasury = useRead(
    needsTreasury ? deployment?.deploymentId : undefined,
    async () => {
      const view = await readTreasuryView(deployment!);
      if (
        view.deploymentId !== deployment?.deploymentId ||
        view.poolId !== deployment.pool.poolId ||
        view.unit !== 'usdcAtomic'
      )
        throw new Error('Treasury observations belong to another deployment.');
      return view;
    },
    deployment ? readInterval(deployment) : 3_000,
  );
  const view = treasury.value;
  const disconnected = !wallet.account;
  const knownWalletNetwork =
    wallet.chainId === undefined
      ? 'Network unknown'
      : chainName(wallet.chainId);
  const stale = view && !fresh(view, treasury.error);
  const context = deployment && {
    deployment,
    view,
    viewError: treasury.error,
    wallet,
    refresh: treasury.refresh,
  };
  const nav = operator
    ? [
        {
          href: '/operator/v02',
          label: 'Operator console',
          icon: Activity,
          active: true,
        },
      ]
    : [
        {
          href: '/treasury',
          label: 'Treasury',
          icon: Wallet,
          active: entry === 'treasury',
        },
        {
          href: '/pools',
          label: 'Pools',
          icon: LayoutGrid,
          active: entry === 'pools',
        },
        {
          href: '/liquidity',
          label: 'My liquidity',
          icon: Droplets,
          active: entry === 'liquidity',
        },
      ];
  let content;
  if (!context)
    content = (
      <>
        <PageHead
          {...(operator
            ? { eyebrow: 'Operator workspace' }
            : entry === 'liquidity' || entry === 'treasury'
              ? { eyebrow: 'Liquidity network' }
              : {})}
          title={
            operator
              ? 'Operator console'
              : entry === 'liquidity'
                ? 'My liquidity'
                : entry === 'treasury'
                  ? 'Merchant treasury'
                  : 'Pools'
          }
        >
          Tidepool pooled treasury
        </PageHead>
        {config.error ? (
          <Notice alert>
            {config.error}{' '}
            <button
              type="button"
              className="p02-text-button"
              onClick={config.refresh}
            >
              Retry deployment
            </button>
          </Notice>
        ) : (
          <Notice>Reading the pool registry…</Notice>
        )}
      </>
    );
  else if (operator && id === 'intents' && operatorId && isHash(operatorId))
    content = <IntentPage {...context} id={operatorId} operatorView />;
  else if (operator) content = <Operator {...context} />;
  else if (entry === 'treasury' && scope === 'intents' && id && isHash(id))
    content = <IntentPage {...context} id={id} operatorView={false} />;
  else if (entry === 'treasury')
    content = (
      <Treasury
        {...context}
        correctiveView={scope === 'corrective'}
        section={
          scope === 'rebalancing' || scope === 'withdraw'
            ? { kind: scope }
            : scope === 'vaults'
              ? id === 'new'
                ? { kind: 'add-vault' }
                : { kind: 'vault', chainId: Number(id) }
              : undefined
        }
        paymentReceipt={
          scope === 'receipts' &&
          id &&
          /^\d+$/.test(id) &&
          operatorId &&
          isHash(operatorId)
            ? { chainId: Number(id), hash: operatorId }
            : undefined
        }
      />
    );
  else if (entry === 'liquidity') content = <Liquidity {...context} />;
  else if (entry === 'flow') content = <SweepFlowPage {...context} />;
  else if (scope && scope === context.deployment.pool.poolId)
    content = <PoolDetail {...context} />;
  else if (scope)
    content = (
      <PageHead eyebrow="Liquidity network" title="Pool unavailable">
        The selected pool has no registry entry.{' '}
        <a href="/pools">Browse registered pools</a>.
      </PageHead>
    );
  else content = <Pools {...context} />;

  const treasuryHome = entry === 'treasury' && !scope;
  const treasuryStatus = context && needsTreasury && !poolDetail && (
    <StateStrip>
      <span>
        {stale
          ? 'Stale treasury read'
          : view
            ? 'Live treasury read'
            : treasury.error
              ? 'Treasury read unavailable'
              : 'Reading treasury'}
        {view && <> · {when(view.timestamp)}</>}
      </span>
      <button
        className="p02-text-button"
        type="button"
        onClick={treasury.refresh}
      >
        <RefreshCw size={14} aria-hidden="true" />
        {stale || treasury.error ? 'Retry data' : 'Refresh data'}
      </button>
    </StateStrip>
  );
  return (
    <div className="p02-shell">
      <a className="p02-skip" href="#workspace-content">
        Skip to content
      </a>
      <header className="p02-top">
        <div className="p02-top-inner">
          <Brand operator={operator} />
          <nav
            className="p02-nav"
            aria-label={operator ? 'Operator' : 'Participant'}
          >
            {nav.map(({ href, label, icon: Icon, active }) => (
              <a
                key={href}
                href={href}
                aria-current={active ? 'page' : undefined}
              >
                <Icon size={17} aria-hidden="true" />
                {label}
              </a>
            ))}
          </nav>
          <div className="p02-top-tools">
            <a
              className="p02-workspace-link"
              href={operator ? '/treasury' : '/operator/v02'}
            >
              <Shield size={16} aria-hidden="true" />
              {operator ? 'Participant' : 'Operator'}{' '}
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>
            {disconnected ? (
              <button
                type="button"
                className="p02-secondary"
                onClick={() => void wallet.connect()}
              >
                <Wallet size={16} aria-hidden="true" />
                Connect wallet
              </button>
            ) : (
              <span className="p02-account" title={wallet.account}>
                <i aria-hidden="true" />
                {short(wallet.account!)}
                <span>{knownWalletNetwork}</span>
              </span>
            )}
          </div>
        </div>
      </header>
      <main
        className="p02-main"
        id="workspace-content"
        key={`${deployment?.deploymentId}:${wallet.account?.toLowerCase() ?? 'unconnected'}:${wallet.identity}`}
      >
        {wallet.error && <Notice alert>{wallet.error}</Notice>}
        {!treasuryHome && treasuryStatus}
        {content}
        {treasuryHome && treasuryStatus}
      </main>
      <footer className="p02-footer">
        <span>Tidepool · Pooled treasury</span>
      </footer>
    </div>
  );
}
