import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { ArrowRight, Box, Clock3, Database, Waves, Wallet } from 'lucide-react';
import type { PooledObservation } from '@reactive402/shared/pooled';
import {
  chainName,
  short,
  usd,
  when,
  type ActionState,
  type LocalWallet,
} from './local.js';

export function Select(props: ComponentProps<'select'>) {
  return (
    <span className="p02-select">
      <select {...props} />
    </span>
  );
}

export function PageHead({
  eyebrow,
  title,
  children,
  action,
}: {
  eyebrow?: string;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <header className="p02-page-head">
      <div>
        {eyebrow && <p className="p02-eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        <p>{children}</p>
      </div>
      {action}
    </header>
  );
}
export function Panel({
  title,
  icon,
  children,
  id,
}: {
  title: string;
  icon?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section className="p02-panel" id={id}>
      <h2>
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}
export function Chip({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: 'neutral' | 'ready' | 'warn' | 'alert';
}) {
  return (
    <span className="p02-chip" data-tone={tone}>
      {children}
    </span>
  );
}
export function ChainTag({ id }: { id: string | number }) {
  return (
    <span className="p02-chain" data-chain={id}>
      <i aria-hidden="true" />
      {chainName(id)}
    </span>
  );
}
export function Reference({
  value,
  full = false,
}: {
  value: string;
  full?: boolean;
}) {
  return (
    <code className="p02-reference" title={value}>
      {full ? value : short(value)}
    </code>
  );
}
const explorers: Record<number, string> = {
  84532: 'https://sepolia.basescan.org',
  1301: 'https://sepolia.uniscan.xyz',
  5318007: 'https://lasna.reactscan.net',
};
export function TransactionRef({
  chain,
  hash,
  full = false,
}: {
  chain: number;
  hash: string;
  full?: boolean;
}) {
  const explorer = explorers[chain];
  const reference = <Reference value={hash} full={full} />;
  return explorer ? (
    <a
      href={`${explorer}/tx/${hash}`}
      target="_blank"
      rel="noreferrer"
      aria-label={`View transaction ${hash} on ${chainName(chain)} explorer`}
    >
      {reference}
    </a>
  ) : (
    reference
  );
}
export function Observation({ value }: { value: PooledObservation | null }) {
  return value ? (
    <span className="p02-observation">
      <Clock3 size={13} aria-hidden="true" />
      {when(value.timestamp)} · block {value.blockNumber}
    </span>
  ) : (
    <span className="p02-observation">Observation unavailable</span>
  );
}
export function Notice({
  children,
  alert = false,
}: {
  children: ReactNode;
  alert?: boolean;
}) {
  return (
    <div className="p02-notice" role={alert ? 'alert' : 'status'}>
      {children}
    </div>
  );
}
export function Receipt({ action }: { action: ActionState }) {
  const { tx, receipt, receiptError, error, success } = action;
  return (
    <>
      {error && <Notice alert>{error}</Notice>}
      {success && <Notice>{success}</Notice>}
      {action.review && <TransactionReview action={action} />}
      {action.submission && !action.review && (
        <Notice>
          Preparing {action.submission.toLowerCase()}. Check your wallet when
          prompted.
        </Notice>
      )}
      {tx && !action.submission && (
        <div className="p02-receipt" role="status">
          <div>
            <strong>{tx.label}</strong>
            <ChainTag id={tx.chain} />
          </div>
          <p>
            {receiptError
              ? 'Receipt read unavailable.'
              : receipt === 'success'
                ? 'Transaction confirmed on this chain.'
                : receipt === 'reverted'
                  ? 'Transaction reverted. Review current state and retry.'
                  : 'Transaction submitted · awaiting receipt.'}
          </p>
          <TransactionRef chain={tx.chain} hash={tx.hash} full />
          {receiptError && (
            <button
              type="button"
              className="p02-text-button"
              onClick={action.retry}
            >
              Retry receipt
            </button>
          )}
        </div>
      )}
    </>
  );
}

function TransactionReview({ action }: { action: ActionState }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const review = action.review!;
  return (
    <dialog
      ref={dialog}
      className="p02-tx-review"
      aria-label="Review transaction"
      onCancel={(event) => {
        event.preventDefault();
        action.decide(false);
      }}
    >
      <h2>Review transaction</h2>
      <p>{review.effect}</p>
      <dl className="p02-summary">
        <div>
          <dt>Chain</dt>
          <dd>
            <ChainTag id={review.chain} />
          </dd>
        </div>
        <div>
          <dt>Account</dt>
          <dd>
            <Reference value={review.account} full />
          </dd>
        </div>
        <div>
          <dt>Estimated gas</dt>
          <dd>{review.gas.toLocaleString()} gas</dd>
        </div>
      </dl>
      <div className="p02-tx-actions">
        <button
          type="button"
          className="p02-secondary"
          onClick={() => action.decide(false)}
        >
          Cancel
        </button>
        <button type="button" onClick={() => action.decide(true)}>
          Continue to wallet
        </button>
      </div>
    </dialog>
  );
}
export function SignButton({
  wallet,
  chain,
  disabled,
  children,
  confirm,
}: {
  wallet: LocalWallet;
  chain: number;
  disabled?: boolean;
  children: ReactNode;
  confirm: () => void;
}) {
  if (!wallet.account)
    return (
      <button type="button" onClick={() => void wallet.connect()}>
        <Wallet size={16} />
        Connect wallet
      </button>
    );
  if (wallet.chainId !== chain)
    return (
      <button
        type="button"
        className="p02-secondary"
        disabled={disabled}
        onClick={() => void wallet.switchTo(chain)}
      >
        Switch to {chainName(chain)}
      </button>
    );
  return (
    <button type="button" disabled={disabled} onClick={confirm}>
      {children}
    </button>
  );
}
export function Flow({
  source,
  destination,
  children,
}: {
  source: number | string;
  destination: number | string;
  children?: ReactNode;
}) {
  return (
    <div className="p02-flow">
      <ChainTag id={source} />
      <ArrowRight size={20} aria-label="to" />
      <ChainTag id={destination} />
      {children}
    </div>
  );
}
type BucketItem = {
  chainId: number;
  free: string | null;
  reserved: string | null;
  held?: string | null;
  floor?: string;
  loading?: boolean;
  status: string;
  observation: PooledObservation | null;
};
function maxOf(a: bigint, b: bigint) {
  return a > b ? a : b;
}
function scaleFor(max: bigint) {
  const base = 10n ** BigInt(max.toString().length - 1);
  return (((max * 2n + base - 1n) / base) * base) / 2n;
}
function percent(value: bigint, scale: bigint) {
  return `${Number((value * 10000n) / scale) / 100}%`;
}
export function Buckets({
  items,
  entity,
}: {
  items: BucketItem[];
  entity: string;
}) {
  const scale = scaleFor(
    items.reduce(
      (max, item) =>
        maxOf(
          max,
          maxOf(
            BigInt(item.free ?? 0) + BigInt(item.reserved ?? 0),
            BigInt(item.floor ?? 0),
          ),
        ),
      1_000_000n,
    ),
  );
  return (
    <div className="p02-buckets">
      {items.map((item) => (
        <article
          className="p02-bucket"
          key={item.chainId}
          data-chain={item.chainId}
        >
          <header>
            <ChainTag id={item.chainId} />
            <Chip
              tone={
                item.status === 'ready' || item.status === 'Accepting'
                  ? 'ready'
                  : 'neutral'
              }
            >
              {item.status === 'ready' ? 'Observed' : item.status}
            </Chip>
          </header>
          <div className="p02-bucket-content">
            <div className="p02-gauge" aria-hidden="true">
              <div className="p02-axis">
                <span>{usd(scale).replace(' USDC', '')}</span>
                <span>{usd(scale / 2n).replace(' USDC', '')}</span>
                <span>0</span>
              </div>
              <div className="p02-vessel">
                <div className="p02-tick" />
                {item.free !== null && (
                  <div
                    className="p02-free"
                    style={{ height: percent(BigInt(item.free), scale) }}
                  />
                )}
                {item.reserved !== null && (
                  <div
                    className="p02-reserved"
                    style={{
                      height: percent(BigInt(item.reserved), scale),
                      bottom: percent(BigInt(item.free ?? 0), scale),
                    }}
                  />
                )}
                {item.floor !== undefined && (
                  <div
                    className="p02-floor"
                    style={{ bottom: percent(BigInt(item.floor), scale) }}
                  />
                )}
                {item.free === null && (
                  <div className="p02-unknown">{item.loading ? '…' : '?'}</div>
                )}
              </div>
            </div>
            <dl
              aria-label={`${chainName(item.chainId)} ${entity}`}
              className="p02-metrics"
            >
              <div>
                <dt>
                  <i className="p02-key-free" />
                  Free
                </dt>
                <dd>{item.loading ? 'Loading…' : usd(item.free)}</dd>
              </div>
              <div>
                <dt>
                  <i className="p02-key-reserved" />
                  Reserved
                </dt>
                <dd>{item.loading ? 'Loading…' : usd(item.reserved)}</dd>
              </div>
              {item.floor !== undefined && (
                <div>
                  <dt>
                    <i className="p02-key-floor" />
                    Source floor
                  </dt>
                  <dd>{item.loading ? 'Loading…' : usd(item.floor)}</dd>
                </div>
              )}
              {item.held !== undefined && (
                <div>
                  <dt>Exit claims</dt>
                  <dd>{item.loading ? 'Loading…' : usd(item.held)}</dd>
                </div>
              )}
            </dl>
          </div>
          <Observation value={item.observation} />
        </article>
      ))}
    </div>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="p02-empty">
      <Box aria-hidden="true" size={19} />
      {children}
    </p>
  );
}
export function Brand({ operator }: { operator: boolean }) {
  return (
    <a href={operator ? '/operator/v02' : '/treasury'} className="p02-brand">
      <span>
        <Waves size={23} aria-hidden="true" />
      </span>
      <strong>Tidepool</strong>
    </a>
  );
}
export function StateStrip({ children }: { children: ReactNode }) {
  return (
    <div className="p02-state-strip">
      <Database size={15} aria-hidden="true" />
      {children}
    </div>
  );
}
