import { useState, type ReactNode } from 'react';
import { ArrowDownLeft, ChevronRight, Copy } from 'lucide-react';
import { isAddress, isHash, type Address, type Hash } from 'viem';
import { api, chainName, usd, useRead } from './local.js';
import {
  ChainTag,
  Chip,
  Empty,
  Notice,
  PageHead,
  Panel,
  Reference,
  TransactionRef,
} from './ui.js';

interface ReceiptScope {
  deploymentId: string;
  merchantId: string;
  interval?: number | undefined;
}
interface Payment {
  chainId: number;
  transactionHash: Hash;
  vault: Address;
  amount: string;
  service?: string;
}
interface ReceiptKey {
  chainId: number;
  hash: string;
}
function validPayment(value: unknown): value is Payment {
  if (typeof value !== 'object' || value === null) return false;
  const payment = value as Partial<Payment>;
  return (
    Number.isSafeInteger(payment.chainId) &&
    Number(payment.chainId) > 0 &&
    typeof payment.transactionHash === 'string' &&
    isHash(payment.transactionHash) &&
    typeof payment.vault === 'string' &&
    isAddress(payment.vault) &&
    typeof payment.amount === 'string' &&
    /^\d+$/.test(payment.amount)
  );
}

function usePayments(scope: ReceiptScope, receipt?: ReceiptKey) {
  const suffix = receipt
    ? `/${receipt.chainId}/${encodeURIComponent(receipt.hash)}`
    : '';
  const path = `/merchants/${encodeURIComponent(scope.merchantId)}/receipts${suffix}`;
  return useRead(
    `${scope.deploymentId}:${path}`,
    async () => {
      const response = await fetch(api + path, { cache: 'no-store' });
      if (!response.ok) throw new Error('Payment records could not be loaded.');
      const data = (await response.json()) as ReceiptScope & {
        receipts: unknown;
      };
      if (
        data.deploymentId !== scope.deploymentId ||
        data.merchantId !== scope.merchantId ||
        !Array.isArray(data.receipts) ||
        !data.receipts.every(validPayment)
      )
        throw new Error(
          'Could not verify the payment records for this merchant.',
        );
      if (
        receipt &&
        (data.receipts.length > 1 ||
          data.receipts.some(
            (row) =>
              row.chainId !== receipt.chainId ||
              row.transactionHash.toLowerCase() !== receipt.hash.toLowerCase(),
          ))
      )
        throw new Error(
          'The payment record differs from the requested receipt.',
        );
      return data.receipts;
    },
    scope.interval,
  );
}

export function CopyValue({
  value,
  label,
  children,
  buttonText = 'Copy',
}: {
  value: string;
  label: string;
  children?: ReactNode;
  buttonText?: string;
}) {
  const [feedback, setFeedback] = useState<{ value: string; text: string }>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback({ value, text: 'Copied' });
    } catch {
      setFeedback({ value, text: 'Select the full value to copy it.' });
    }
  }
  return (
    <span className="p02-reference-actions">
      {children ?? <Reference value={value} full />}{' '}
      <button
        type="button"
        className="p02-text-button"
        aria-label={`Copy ${label}`}
        onClick={() => void copy()}
      >
        <Copy size={14} aria-hidden="true" /> {buttonText}
      </button>{' '}
      <span role="status">{feedback?.value === value && feedback.text}</span>
    </span>
  );
}

function ReadIssue({ read }: { read: ReturnType<typeof usePayments> }) {
  return read.error ? (
    <Notice alert>
      {read.error}{' '}
      {read.value?.length ? 'Showing the last confirmed receipts. ' : ''}
      <button type="button" className="p02-text-button" onClick={read.refresh}>
        Retry receipt lookup
      </button>
    </Notice>
  ) : null;
}

export function PaymentActivity(scope: ReceiptScope) {
  const read = usePayments(scope);
  return (
    <Panel title="Recent payments" id="recent-payments">
      <ReadIssue read={read} />
      {!read.value?.length && !read.error && (
        <Notice>
          {read.value
            ? 'Your first confirmed USDC payment will appear here.'
            : 'Checking for payments…'}
        </Notice>
      )}
      {!!read.value?.length && (
        <ul
          className="p02-payment-ledger"
          aria-label="Incoming USDC payments"
          aria-live="polite"
        >
          {read.value.map((row) => (
            <li key={`${row.chainId}:${row.transactionHash}`}>
              <a
                href={`/treasury/receipts/${row.chainId}/${row.transactionHash}`}
                className="p02-payment-row"
                aria-label={`Incoming ${usd(row.amount)} on ${chainName(row.chainId)}, paid. Open receipt ending in ${row.transactionHash.slice(-8)}`}
              >
                <span>
                  <ArrowDownLeft size={16} aria-hidden="true" /> Incoming
                </span>
                <strong>{usd(row.amount)}</strong>
                <ChainTag id={row.chainId} />
                <Chip tone="ready">Paid</Chip>
                <ChevronRight size={16} aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function PaymentReceiptDetail(props: ReceiptScope & ReceiptKey) {
  const read = usePayments(props, props);
  const row = read.value?.[0];
  const service = typeof row?.service === 'string' ? row.service.trim() : '';
  return (
    <>
      <a href="/treasury#recent-payments" className="p02-inline-link">
        Back to Treasury
      </a>
      <PageHead eyebrow="Treasury activity" title="Payment receipt">
        {row
          ? `Your vault received ${usd(row.amount)} on ${chainName(row.chainId)}.`
          : 'Incoming USDC payment'}
      </PageHead>
      <Panel title="Payment details">
        <ReadIssue read={read} />
        {row ? (
          <>
            <Chip tone="ready">Paid</Chip>
            <dl className="p02-summary">
              {service && (
                <div>
                  <dt>Paid for</dt>
                  <dd>{service}</dd>
                </div>
              )}
              <div>
                <dt>Amount received</dt>
                <dd>{usd(row.amount)}</dd>
              </div>
              <div>
                <dt>Payment chain</dt>
                <dd>
                  <ChainTag id={row.chainId} />
                </dd>
              </div>
              <div>
                <dt>Credited vault</dt>
                <dd>
                  <CopyValue value={row.vault} label="credited vault address" />
                </dd>
              </div>
              <div>
                <dt>Payment transaction</dt>
                <dd>
                  <CopyValue
                    value={row.transactionHash}
                    label="payment transaction hash"
                  >
                    <TransactionRef
                      chain={row.chainId}
                      hash={row.transactionHash}
                      full
                    />
                  </CopyValue>
                </dd>
              </div>
            </dl>
          </>
        ) : !read.error ? (
          <Empty>
            {read.value
              ? 'No matching receipt was found for this merchant on this chain.'
              : 'Reading the payment receipt…'}
          </Empty>
        ) : null}
      </Panel>
    </>
  );
}
