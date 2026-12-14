import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  CirclePlus,
  Vault,
  SlidersHorizontal,
  Wallet,
} from 'lucide-react';
import { formatUsdc } from '@reactive402/shared';
import {
  type PooledMerchant,
  type PooledPolicyView,
  type PooledSourceRuleView,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import {
  encodeFunctionData,
  isAddressEqual,
  isHash,
  keccak256,
  type Hex,
} from 'viem';
import {
  api,
  chainName,
  get,
  readInterval,
  usd,
  useAction,
  useRead,
  when,
} from './local.js';
import { Corrective } from './Corrective.js';
import { MerchantVaults, type MerchantVaultView } from './MerchantVaults.js';
import {
  CopyValue,
  PaymentActivity,
  PaymentReceiptDetail,
} from './PaymentActivity.js';
import type { PoolContext } from './PoolPages.js';
import {
  blockedReason,
  endpoint,
  manifestMerchant,
  mandateRule,
  mandates,
  previewPolicy,
  publishEndpoint,
  readMerchantVault,
  registeredMerchant,
  requireMerchant,
  requireMerchantVault,
  type AcceptanceView,
  type MandateRule,
  type PolicyDraft,
  type PolicyTerms,
  type PolicyRouteDraft,
} from './treasury-data.js';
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

type TreasurySection =
  | { kind: 'add-vault' | 'rebalancing' | 'withdraw' }
  | { kind: 'vault'; chainId: number };

export function Treasury(
  context: PoolContext & {
    correctiveView?: boolean;
    section: TreasurySection | undefined;
    paymentReceipt: { chainId: number; hash: string } | undefined;
  },
) {
  const { deployment: d, wallet } = context;
  const correctiveWallet =
    wallet.account &&
    isAddressEqual(wallet.account, d.correctiveParticipant.owner);
  if (context.correctiveView && correctiveWallet)
    return <Corrective {...context} />;
  if (context.paymentReceipt && wallet.account) {
    return (
      <PaymentReceiptDetail
        {...context.paymentReceipt}
        deploymentId={d.deploymentId}
        merchantId={registeredMerchant(d, wallet.account).merchantId}
        interval={readInterval(d)}
      />
    );
  }
  if (wallet.account)
    return (
      <Merchant {...context} merchant={registeredMerchant(d, wallet.account)} />
    );
  return (
    <>
      {context.section && <TreasuryBack />}
      <PageHead title="Merchant treasury">
        {context.paymentReceipt
          ? 'Connect your wallet to view this payment receipt.'
          : 'Open a USDC vault, move funds across networks, or withdraw to your wallet.'}
      </PageHead>
      {context.section || context.paymentReceipt ? (
        <Panel title="Connect your wallet" icon={<Wallet size={20} />}>
          <p>Use the wallet that owns your merchant vaults.</p>
          <button type="button" onClick={() => void wallet.connect()}>
            Connect wallet
          </button>
        </Panel>
      ) : (
        <TreasuryActions>
          <p>
            A vault holds USDC on one network. Connect your wallet to open one
            or view your vaults.
          </p>
          <button type="button" onClick={() => void wallet.connect()}>
            Connect wallet
          </button>
        </TreasuryActions>
      )}
    </>
  );
}

function TreasuryBack() {
  return (
    <a className="p02-inline-link" href="/treasury">
      Back to Treasury
    </a>
  );
}

function TreasuryActions({ children }: { children: React.ReactNode }) {
  return (
    <div className="p02-treasury-actions">
      <Panel title="Vaults" icon={<Vault size={21} />}>
        {children}
      </Panel>
      <Panel title="Rebalancing" icon={<SlidersHorizontal size={21} />}>
        <p>Choose where Tidepool sends funds from your vault automatically.</p>
        <a className="p02-inline-link" href="/treasury/rebalancing">
          Set up rebalancing <ArrowRight size={16} />
        </a>
      </Panel>
      <Panel title="Withdraw funds" icon={<ArrowUpRight size={21} />}>
        <p>Move available USDC from a vault to your wallet.</p>
        <a className="p02-inline-link" href="/treasury/withdraw">
          Withdraw funds <ArrowRight size={16} />
        </a>
      </Panel>
    </div>
  );
}

function NetworkSelect({
  chainId,
  chains,
  onChange,
}: {
  chainId: number;
  chains: number[];
  onChange: (id: number) => void;
}) {
  return (
    <div className="p02-checkout-controls p02-form">
      <label>
        Vault network
        <Select
          value={chainId}
          onChange={(event) => onChange(Number(event.target.value))}
        >
          {chains.map((id) => (
            <option key={id} value={id}>
              {chainName(id)}
            </option>
          ))}
        </Select>
      </label>
    </div>
  );
}

function PaymentLink({ merchantId }: { merchantId: string }) {
  const path = `${api}/merchants/${merchantId}/report`;
  return (
    <>
      <p>
        Share this link with buyers. They can pay in USDC using an x402 payment
        client.
      </p>
      <div className="p02-checkout-link">
        <CopyValue
          label="report URL"
          buttonText="Copy payment link"
          value={new URL(path, window.location.origin).href}
        >
          <a className="p02-inline-link" href={path}>
            Open payment link <ArrowRight size={16} />
          </a>
        </CopyValue>
      </div>
    </>
  );
}

function Merchant(
  context: PoolContext & {
    merchant: PooledMerchant;
    section: TreasurySection | undefined;
  },
) {
  const { deployment: d, wallet, view, merchant, section } = context;
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const update = () => {
      if (!document.hidden) setNow(Math.floor(Date.now() / 1000));
    };
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const [selected, selectChain] = useState<number>();
  const [saved, setSaved] = useState<SignedMerchantEndpoint>();
  const lastVaultReads = useRef(
    new Map<number, MerchantVaultView['lastObservation']>(),
  );
  const endpointRead = useRead(
    `${d.deploymentId}:${merchant.merchantId}`,
    () => endpoint(merchant),
    readInterval(d),
  );
  const vaults = useRead(
    `${d.deploymentId}:${merchant.merchantId}:vaults`,
    () =>
      Promise.all(
        d.routes.map(async ({ chainId }): Promise<MerchantVaultView> => {
          try {
            const binding = await readMerchantVault(
              d,
              merchant,
              wallet.account!,
              chainId,
            );
            lastVaultReads.current.set(chainId, binding?.observation);
            return { chainId, binding };
          } catch {
            return {
              chainId,
              error: 'The receiving vault could not be verified.',
              ...(lastVaultReads.current.get(chainId)
                ? { lastObservation: lastVaultReads.current.get(chainId)! }
                : {}),
            };
          }
        }),
      ),
    readInterval(d),
  );
  const record =
    saved &&
    (!endpointRead.value ||
      BigInt(saved.document.revision) >
        BigInt(endpointRead.value.document.revision))
      ? saved
      : endpointRead.value;
  const accepted = record?.document.acceptedChainIds ?? [];
  const expired = !!record && BigInt(record.document.expiresAt) <= BigInt(now);
  const options = useRead(
    record
      ? `${d.deploymentId}:${merchant.merchantId}:${record.document.revision}`
      : undefined,
    () => get<AcceptanceView>(`/merchants/${merchant.merchantId}/accepts`),
    readInterval(d),
  );
  const acceptance =
    !expired &&
    !endpointRead.error &&
    !options.error &&
    options.value?.deploymentId === d.deploymentId &&
    options.value?.merchantId === merchant.merchantId &&
    options.value.revision === record?.document.revision
      ? options.value
      : undefined;
  const advertised = (chainId: number) =>
    accepted.includes(chainId) &&
    acceptance?.accepts.some(
      (option) => option.network === `eip155:${chainId}`,
    );
  const hasPaymentLink = d.routes.some(({ chainId }) => advertised(chainId));
  const refreshAcceptance = () => {
    endpointRead.refresh();
    options.refresh();
  };
  const policy = view?.policies.find(
    (p) => p.merchantId === merchant.merchantId,
  );
  const intents = (view?.intents ?? [])
    .filter((i) => i.terms.merchantId === merchant.merchantId)
    .reverse();
  const hasActiveTransfer = intents.some(
    (i) => !['COMPLETED', 'CANCELLED'].includes(i.status),
  );
  const quote = policy?.evaluations.find((q) => 'quote' in q);
  const chainIds = d.routes.map(({ chainId }) => chainId);
  const knownVaults = vaults.value?.filter((item) => item.binding) ?? [];
  const unopenedVaults =
    vaults.value?.filter((item) => item.binding === null) ?? [];
  const unverifiedVaults = vaults.value?.filter((item) => item.error) ?? [];
  const refreshVaults = () => {
    vaults.refresh();
    refreshAcceptance();
  };
  if (section?.kind === 'add-vault' || section?.kind === 'withdraw') {
    const adding = section.kind === 'add-vault';
    const defaultChain = adding
      ? unopenedVaults[0]?.chainId
      : knownVaults.find((item) => item.binding?.free)?.chainId;
    const mode = adding ? 'create' : 'withdraw';
    const candidates = adding
      ? chainIds
      : [...knownVaults, ...unverifiedVaults].map(({ chainId }) => chainId);
    const chain =
      selected !== undefined && candidates.includes(selected)
        ? selected
        : (defaultChain ?? candidates[0]);
    return (
      <>
        <TreasuryBack />
        <PageHead title={adding ? 'Add a vault' : 'Withdraw funds'}>
          {adding
            ? 'Choose the network where your vault will hold USDC.'
            : 'Send available USDC to your connected wallet on the vault’s network.'}
        </PageHead>
        <Panel title={adding ? 'Open a vault' : 'Choose a vault'}>
          {chain === undefined ? (
            vaults.value ? (
              <>
                <p>Open a vault before withdrawing funds.</p>
                <a className="p02-button" href="/treasury/vaults/new">
                  Add a vault
                </a>
              </>
            ) : (
              <Notice>Checking for vaults…</Notice>
            )
          ) : (
            <>
              <NetworkSelect
                chainId={chain}
                chains={candidates}
                onChange={selectChain}
              />
              <MerchantVaults
                deployment={d}
                wallet={wallet}
                merchant={merchant}
                selectedChain={chain}
                vaults={vaults.value}
                mode={mode}
                onCreate={() => selectChain(chain)}
                refresh={refreshVaults}
              />
            </>
          )}
        </Panel>
      </>
    );
  }
  if (section?.kind === 'vault') {
    const chain = section.chainId;
    const vault = knownVaults.find(({ chainId }) => chainId === chain)?.binding;
    const valid = chainIds.includes(chain);
    const unknown = unverifiedVaults.some(({ chainId }) => chainId === chain);
    return (
      <>
        <TreasuryBack />
        <PageHead
          title={
            valid ? `Configure ${chainName(chain)} vault` : 'Vault unavailable'
          }
        >
          Manage where buyers’ USDC payments go on this network.
        </PageHead>
        {valid && (
          <Panel title="Receive USDC payments">
            {vault ? (
              <>
                <p>
                  Buyers pay this vault in USDC. Your connected wallet owns the
                  vault.
                </p>
                <CopyValue label="vault address" value={vault.vault.address} />
                <Acceptance
                  {...context}
                  record={record}
                  readError={endpointRead.error ?? options.error}
                  acceptance={acceptance}
                  expired={expired}
                  selectedChain={chain}
                  vaults={vaults.value}
                  refreshAcceptance={refreshAcceptance}
                  onSaved={setSaved}
                />
                {advertised(chain) && (
                  <PaymentLink merchantId={merchant.merchantId} />
                )}
                <details className="p02-checkout-details">
                  <summary>Wallet and merchant details</summary>
                  <p>Owner and signer</p>
                  <CopyValue label="owner wallet" value={wallet.account!} />
                  <p>Merchant ID for this deployment</p>
                  <CopyValue label="merchant ID" value={merchant.merchantId} />
                </details>
              </>
            ) : unknown ? (
              <Notice alert>
                Vault status unknown.{' '}
                <button
                  type="button"
                  className="p02-text-button"
                  onClick={refreshVaults}
                >
                  Retry vault read
                </button>
              </Notice>
            ) : vaults.value ? (
              <>
                <p>
                  There is no vault on this network for the connected wallet.
                </p>
                <a className="p02-button" href="/treasury/vaults/new">
                  Add a vault
                </a>
              </>
            ) : (
              <Notice>Checking for your vault…</Notice>
            )}
          </Panel>
        )}
      </>
    );
  }
  if (section?.kind === 'rebalancing') {
    return (
      <>
        <TreasuryBack />
        <PageHead title="Set up rebalancing">
          Choose a destination for USDC sent automatically from your vault.
        </PageHead>
        <Policy
          {...context}
          policy={policy}
          record={record}
          vaults={vaults.value}
          refreshAcceptance={refreshAcceptance}
          refreshVaults={refreshVaults}
          settingsError={endpointRead.error}
        />
      </>
    );
  }
  return (
    <>
      <PageHead
        title="Merchant treasury"
        action={
          isAddressEqual(wallet.account!, d.correctiveParticipant.owner) && (
            <a href="/treasury/corrective">
              Corrective liquidity <ArrowRight size={16} />
            </a>
          )
        }
      >
        Open a USDC vault, move funds across networks, or withdraw to your
        wallet.
      </PageHead>
      <TreasuryActions>
        {!!knownVaults.length && (
          <ul className="p02-vault-list" aria-label="Your vaults">
            {knownVaults.map(({ chainId, binding }) => (
              <li key={chainId}>
                <ChainTag id={chainId} />
                <span>
                  {binding
                    ? `${usd(binding.free)} available`
                    : vaults.error
                      ? 'Unknown available'
                      : 'Loading…'}
                </span>
                <a
                  className="p02-inline-link"
                  href={`/treasury/vaults/${chainId}`}
                  aria-label={`Configure ${chainName(chainId)} vault`}
                >
                  Configure <ArrowRight size={15} />
                </a>
              </li>
            ))}
          </ul>
        )}
        {!knownVaults.length && (
          <p>
            {!vaults.value
              ? 'Checking for your vaults…'
              : unopenedVaults.length === chainIds.length
                ? 'Start by opening a vault to hold USDC on a network.'
                : 'No vaults could be verified yet.'}
          </p>
        )}
        {!!unopenedVaults.length && (
          <a className="p02-button" href="/treasury/vaults/new">
            Add a vault
          </a>
        )}
        {!!unverifiedVaults.length && (
          <Notice alert>
            Vault status unknown on{' '}
            {unverifiedVaults
              .map(({ chainId }) => chainName(chainId))
              .join(' and ')}
            .{' '}
            <button
              type="button"
              className="p02-text-button"
              onClick={refreshVaults}
            >
              Retry vault reads
            </button>
          </Notice>
        )}
      </TreasuryActions>
      {hasPaymentLink && (
        <Panel title="Payment link">
          <PaymentLink merchantId={merchant.merchantId} />
        </Panel>
      )}
      <PaymentActivity
        deploymentId={d.deploymentId}
        merchantId={merchant.merchantId}
        interval={readInterval(d)}
      />
      <Panel title="Rebalancing activity">
        {!hasActiveTransfer && quote && 'quote' in quote && (
          <Flow
            source={quote.sourceChainId}
            destination={quote.quote.terms.destinationChainId}
          >
            <span>
              Next eligible lot · {usd(quote.quote.terms.netCredit)} net
            </span>
          </Flow>
        )}
        {intents.length ? (
          <div className="p02-records">
            {intents.map((intent) => (
              <article key={intent.matchId}>
                <header>
                  <Flow
                    source={intent.terms.sourceChainId}
                    destination={intent.terms.destinationChainId}
                  />
                  <Chip
                    tone={intent.status === 'COMPLETED' ? 'ready' : 'neutral'}
                  >
                    {intent.status === 'COMMITTED'
                      ? 'Committed · awaiting payout'
                      : intent.status.toLowerCase()}
                  </Chip>
                </header>
                <p>
                  {usd(intent.terms.grossDebit)} gross ·{' '}
                  {usd(intent.terms.netCredit)} net
                </p>
                {intent.destination === 'COMMITTED_UNPAID' && (
                  <p className="p02-entitlement">
                    Claimable entitlement on{' '}
                    {chainName(intent.terms.destinationChainId)} ·{' '}
                    {usd(intent.terms.netCredit)}{' '}
                    <a href={`/treasury/intents/${intent.matchId}`}>
                      View payout
                    </a>
                  </p>
                )}
                <Observation value={intent.observation} />
                <a
                  className="p02-inline-link"
                  href={`/treasury/intents/${intent.matchId}`}
                >
                  Inspect intent <ArrowRight size={16} />
                </a>
              </article>
            ))}
          </div>
        ) : (
          <Empty>
            {view
              ? 'No automatic transfers yet.'
              : 'Rebalancing history is unavailable.'}
          </Empty>
        )}
      </Panel>
    </>
  );
}

type MerchantContext = PoolContext & {
  merchant: PooledMerchant;
  record: SignedMerchantEndpoint | null | undefined;
  vaults: MerchantVaultView[] | undefined;
  refreshAcceptance: () => void;
};
function Acceptance({
  deployment: d,
  wallet,
  merchant,
  vaults,
  record,
  readError,
  acceptance,
  refreshAcceptance,
  refresh,
  selectedChain,
  expired,
  onSaved,
}: MerchantContext & {
  selectedChain: number;
  expired: boolean;
  onSaved: (record: SignedMerchantEndpoint) => void;
  readError?: string | undefined;
  acceptance?: AcceptanceView | undefined;
}) {
  const [chains, setChains] = useState<number[]>();
  const [review, setReview] = useState<{
    chains: number[];
    revision: string;
  }>();
  const available =
    vaults?.filter((item) => item.binding).map(({ chainId }) => chainId) ?? [];
  const chain = manifestMerchant(d, merchant)
    ? d.coordinator.chainId
    : selectedChain;
  const action = useAction(d, wallet.account, 'acceptance', () => {
    refreshAcceptance();
    refresh();
  });
  const accepted = record?.document.acceptedChainIds ?? [];
  const configured = accepted.includes(selectedChain);
  const selectedOption = acceptance?.accepts.find(
    (option) => option.network === `eip155:${selectedChain}`,
  );
  const canEdit = !readError || (expired && !!record);
  const status =
    record === undefined
      ? readError
        ? 'Payment settings unavailable. Retry the read.'
        : 'Checking payment settings…'
      : configured
        ? expired
          ? 'Payment settings expired. Renew to receive new payments.'
          : selectedOption
            ? `Ready to receive on ${chainName(selectedChain)} · ${usd(selectedOption.amount)} per report`
            : 'Settings saved. Tidepool is waiting for the payment option to be verified.'
        : available.includes(selectedChain)
          ? `Enable USDC payments on ${chainName(selectedChain)}.`
          : undefined;
  return (
    <div className="p02-checkout-settings">
      {status && <Notice>{status}</Notice>}
      {record && (
        <p>
          Payment settings expire {when(record.document.expiresAt)}. Renew here.
        </p>
      )}
      {readError && !expired && (
        <button
          type="button"
          className="p02-text-button"
          onClick={refreshAcceptance}
        >
          Retry payment options
        </button>
      )}
      {chains === undefined ? (
        <button
          type="button"
          onClick={() =>
            setChains(
              !configured && available.includes(selectedChain)
                ? [...accepted, selectedChain]
                : accepted,
            )
          }
          disabled={
            record === undefined ||
            !canEdit ||
            !available.includes(selectedChain)
          }
        >
          {configured && expired
            ? 'Renew payment settings'
            : record === null && available.includes(selectedChain)
              ? `Set up ${chainName(selectedChain)} payments`
              : 'Edit payment settings'}
        </button>
      ) : (
        <div className="p02-form">
          <fieldset>
            <legend>Payments on this network</legend>
            <label className="p02-check">
              <input
                type="checkbox"
                checked={chains.includes(selectedChain)}
                onChange={(event) => {
                  setReview(undefined);
                  setChains(
                    event.target.checked
                      ? [...chains, selectedChain]
                      : chains.filter((id) => id !== selectedChain),
                  );
                }}
              />
              {chainName(selectedChain)}
            </label>
          </fieldset>
          <button
            type="button"
            className="p02-secondary"
            disabled={record === undefined || action.busy}
            onClick={() =>
              setReview({
                chains: d.routes
                  .map((r) => r.chainId)
                  .filter((id) => chains.includes(id)),
                revision: record?.document.revision ?? '0',
              })
            }
          >
            Review payment settings
          </button>
          {review && (
            <div className="p02-review">
              <h3>Payment configuration review</h3>
              {review.chains.map((chainId) => {
                const vault = vaults?.find(
                  (item) => item.chainId === chainId,
                )?.binding;
                return (
                  vault && (
                    <p key={chainId}>
                      {chainName(chainId)} vault{' '}
                      <Reference value={vault.vault.address} full />
                    </p>
                  )
                );
              })}
              <p>
                {review.chains.length
                  ? `Receive USDC on ${review.chains.map(chainName).join(' and ')}. Payments go to the vault on each network.`
                  : 'Stop accepting new USDC payments.'}{' '}
                This signed configuration lasts 24 hours and can be signed by{' '}
                <Reference value={wallet.account!} /> on {chainName(chain)}.
              </p>
              <SignButton
                wallet={wallet}
                chain={chain}
                disabled={action.busy}
                confirm={() =>
                  void action.run(
                    'Payment configuration saved.',
                    chain,
                    async () => {
                      const published = await publishEndpoint(
                        d,
                        merchant,
                        wallet,
                        wallet.account!,
                        review.revision,
                        {
                          acceptedChainIds: review.chains,
                          ...(record?.document.treasury
                            ? { treasury: record.document.treasury }
                            : record === null
                              ? {
                                  treasury: {
                                    policyRevision: '0',
                                    destinationsInPreferenceOrder: [],
                                    allowRetainLocally: false,
                                  },
                                }
                              : {}),
                        },
                        false,
                        chain,
                      );
                      onSaved(published);
                      setReview(undefined);
                      setChains(undefined);
                    },
                  )
                }
              >
                Save payment settings
              </SignButton>
            </div>
          )}
        </div>
      )}
      <Receipt action={action} />
    </div>
  );
}

type Review = {
  entries: { rule: MandateRule; preview: PolicyTerms }[];
  revision: string;
  destinations: number[];
  retain: boolean;
};
function Policy({
  deployment: d,
  wallet,
  merchant,
  vaults,
  record,
  policy,
  refresh,
  refreshAcceptance,
  refreshVaults,
  settingsError,
}: MerchantContext & {
  policy?: PooledPolicyView | undefined;
  refreshVaults: () => void;
  settingsError: string | undefined;
}) {
  const helpId = useId();
  const [draft, setDraft] = useState<PolicyDraft>();
  const [reverse, setReverse] = useState<PolicyRouteDraft>();
  const [review, setReview] = useState<Review>();
  const chain = d.coordinator.chainId;
  const account = wallet.account!;
  const linkKey = [
    'reactive402:policy',
    d.deploymentId,
    account.toLowerCase(),
    merchant.merchantId,
  ].join(':');
  const [link, setLink] = useState(() =>
    savedPreference(
      linkKey,
      d.routes.map((r) => r.chainId),
    ),
  );
  const action = useAction(d, account, 'policy', () => {
    refresh();
    refreshAcceptance();
  });
  const display = policy?.sources[0];
  const sourceChains =
    vaults?.filter((item) => item.binding).map(({ chainId }) => chainId) ?? [];
  function edit() {
    const source = Number(
      display?.sourceChainId ?? sourceChains[0] ?? d.routes[0]!.chainId,
    );
    const destination = Number(
      display?.destinationChainId ??
        d.routes.find((r) => r.chainId !== source)!.chainId,
    );
    setDraft({
      mode: policy?.mode === 'flexible' ? 'flexible' : 'strict',
      source,
      destination,
      retain: policy?.allowRetainLocally ?? false,
      ...routeFields(display),
    });
    setReverse(policy?.sources[1] && routeFields(policy.sources[1]));
    setReview(undefined);
  }
  function updateLink(value: Preference | undefined) {
    setLink(value);
    try {
      if (value) localStorage.setItem(linkKey, JSON.stringify(value));
      else localStorage.removeItem(linkKey);
    } catch {
      /* A later read can always restore the confirmed on-chain revision. */
    }
  }
  function change(next: Partial<PolicyDraft>) {
    setDraft((prev) => prev && { ...prev, ...next });
    setReview(undefined);
  }
  async function live() {
    const binding = await requireMerchant(d, merchant, account);
    const revision = await binding.coord.readContract({
      ...mandates(d),
      functionName: 'revision',
      args: [merchant.merchantId],
    });
    return {
      ...binding,
      freshView: undefined as PoolContext['view'],
      revision,
    };
  }
  async function preview(
    observed: Awaited<ReturnType<typeof live>>['freshView'],
    rule: MandateRule,
    retain: boolean,
  ): Promise<PolicyTerms> {
    if (!observed)
      return {
        explanation: 'Waiting for a current treasury observation.',
        eligible: false,
      };
    return previewPolicy(d, observed, merchant, rule, retain);
  }
  async function reviewDraft() {
    await action.run('', chain, async () => {
      if (!draft) return;
      const { coord, freshView, revision } = await live();
      const block = await coord.getBlock();
      const flexible = draft.mode === 'flexible';
      const retain = flexible && draft.retain;
      const both = flexible && reverse;
      if (flexible && !retain && !both)
        throw new Error(
          'Authorize a reverse route or local retention for a flexible policy.',
        );
      const rules =
        draft.mode === 'paused'
          ? []
          : await Promise.all([
              mandateRule(d, merchant, draft, block.timestamp),
              ...(both
                ? [
                    mandateRule(
                      d,
                      merchant,
                      {
                        ...reverse,
                        source: draft.destination,
                        destination: draft.source,
                      },
                      block.timestamp,
                    ),
                  ]
                : []),
            ]);
      const entries = await Promise.all(
        rules.map(async (rule) => ({
          rule,
          preview: await preview(freshView, rule, retain),
        })),
      );
      setReview({
        entries,
        retain,
        revision: revision.toString(),
        destinations:
          draft.mode === 'paused'
            ? []
            : flexible
              ? [draft.destination, draft.source]
              : [draft.destination],
      });
    });
  }
  async function savePolicy() {
    await action.run('Treasury mandate revision', chain, async () => {
      if (!review) return;
      const { coord, freshView, revision } = await live();
      if (revision.toString() !== review.revision) {
        setReview(undefined);
        throw new Error(
          'This merchant’s policy revision changed. Review the latest state.',
        );
      }
      const rules = review.entries.map((entry) => entry.rule);
      await Promise.all(
        [...new Set(rules.map((rule) => Number(rule.sourceChainId)))].map(
          (id) => requireMerchantVault(d, merchant, account, id),
        ),
      );
      const updated = await Promise.all(
        rules.map((rule) => preview(freshView, rule, review.retain)),
      );
      if (
        updated.some(
          (preview, index) =>
            preview.explanation !==
              review.entries[index]!.preview.explanation ||
            preview.net !== review.entries[index]!.preview.net,
        )
      ) {
        setReview(undefined);
        throw new Error(
          'Treasury inventory or pricing changed. Refresh the policy preview.',
        );
      }
      const { request } = await coord.simulateContract({
        ...mandates(d),
        functionName: 'setPolicy',
        args: [merchant.merchantId, revision, rules],
        account,
      });
      const hash = await action.send(
        wallet,
        chain,
        account,
        request,
        rules.length
          ? 'Record the reviewed limits for future automatic Sweeps.'
          : 'Revoke authorizations for new automatic Sweeps.',
      );
      updateLink({
        revision: (revision + 1n).toString(),
        destinations: review.destinations,
        retain: review.retain,
        rulesDigest: ruleDigest(d, merchant, revision, rules),
      });
      setReview(undefined);
      setDraft(undefined);
      return hash;
    });
  }
  const mismatch =
    policy && policy.revision !== record?.document.treasury?.policyRevision;
  const pendingLink = mismatch
    ? link?.revision === policy.revision
      ? link
      : {
          revision: policy.revision,
          destinations: [
            ...new Set(policy.sources.map((r) => Number(r.destinationChainId))),
          ],
          retain: false,
        }
    : link &&
        link.revision !== record?.document.treasury?.policyRevision &&
        action.receipt === 'success'
      ? link
      : undefined;
  const linkReady =
    pendingLink &&
    (pendingLink.revision === policy?.revision || action.receipt === 'success');
  return (
    <Panel title="Automatic Sweeps" icon={<SlidersHorizontal size={21} />}>
      <p>
        Set limits for new intents. A strict route waits for its configured
        destination. Flexible mode can authorize retaining receipts locally at
        zero settlement fee.
      </p>
      <dl className="p02-summary">
        <div>
          <dt>Mode</dt>
          <dd>{policy?.mode ?? (settingsError ? 'Unknown' : 'Loading…')}</dd>
        </div>
        <div>
          <dt>Mandate revision</dt>
          <dd>
            {policy?.revision ?? (settingsError ? 'Unknown' : 'Loading…')}
          </dd>
        </div>
      </dl>
      {policy?.sources.map((rule) => (
        <div className="p02-entitlement" key={rule.sourceChainId}>
          <Flow
            source={rule.sourceChainId}
            destination={rule.destinationChainId}
          />
          <p>
            Lot {usd(rule.grossLot)} · trigger {usd(rule.accumulationThreshold)}{' '}
            · floor {usd(rule.operatingFloor)}
          </p>
          <p>
            Fee limit {usd(rule.maximumFee)} · valid through{' '}
            {when(rule.expiresAt)}
          </p>
        </div>
      ))}
      {policy?.evaluations.map((evaluation) => (
        <div key={evaluation.sourceChainId} className="p02-entitlement">
          {'quote' in evaluation ? (
            <>
              Eligible {chainName(evaluation.sourceChainId)} lot ·{' '}
              {usd(evaluation.quote.terms.netCredit)} net,{' '}
              {usd(
                BigInt(evaluation.quote.terms.operatorFee) +
                  BigInt(evaluation.quote.terms.poolFee),
              )}{' '}
              fee
            </>
          ) : (
            blockedReason(evaluation.reason)
          )}
        </div>
      ))}
      {pendingLink && linkReady && (
        <div className="p02-review">
          <h3>Publish policy preferences</h3>
          <p>
            Mandate {pendingLink.revision} is recorded. Sign the endpoint
            preferences to activate its destination permissions for new Sweeps.
            Acceptance chains stay as selected.
          </p>
          {pendingLink.destinations.length > 0 && (
            <p>
              Authorized {pendingLink.destinations.map(chainName).join(' → ')}
              {pendingLink.retain
                ? ' · local retention allowed'
                : ' · cross-chain only'}
            </p>
          )}
          <SignButton
            wallet={wallet}
            chain={chain}
            disabled={action.busy || !record}
            confirm={() =>
              void action.run(
                'Policy preferences published.',
                chain,
                async () => {
                  if (!record)
                    throw new Error(
                      'Save a payment configuration before publishing policy preferences.',
                    );
                  if ('rulesDigest' in pendingLink) {
                    const { coord } = await requireMerchant(
                      d,
                      merchant,
                      account,
                    );
                    const next = BigInt(pendingLink.revision);
                    const binding = mandates(d);
                    const routes = await Promise.all(
                      d.routes.map((route) =>
                        coord.readContract({
                          ...binding,
                          functionName: 'sourceRule',
                          args: [merchant.merchantId, BigInt(route.chainId)],
                        }),
                      ),
                    );
                    const active = routes
                      .filter(([revision]) => revision === next)
                      .map(([, rule]) => rule);
                    if (
                      ruleDigest(d, merchant, next - 1n, active) !==
                      pendingLink.rulesDigest
                    ) {
                      updateLink(undefined);
                      throw new Error(
                        'The mined mandate differs from the reviewed rules. Review the recorded revision.',
                      );
                    }
                  }
                  await publishEndpoint(
                    d,
                    merchant,
                    wallet,
                    account,
                    record.document.revision,
                    {
                      acceptedChainIds: record.document.acceptedChainIds,
                      treasury: {
                        policyRevision: pendingLink.revision,
                        destinationsInPreferenceOrder: pendingLink.destinations,
                        allowRetainLocally: pendingLink.retain,
                      },
                    },
                    true,
                    chain,
                  );
                  updateLink(undefined);
                },
              )
            }
          >
            Publish policy preferences
          </SignButton>
        </div>
      )}
      {!draft ? (
        <button
          type="button"
          onClick={edit}
          disabled={action.busy || !record || !sourceChains.length}
        >
          Configure rebalancing
        </button>
      ) : (
        <div className="p02-form">
          <div className="p02-field-with-help">
            <label>
              Rebalancing mode
              <Select
                aria-describedby={helpId + '-mode'}
                value={draft.mode}
                onChange={(e) =>
                  change({ mode: e.target.value as PolicyDraft['mode'] })
                }
              >
                <option value="strict">Strict destination</option>
                <option value="flexible">Flexible authorization</option>
                <option value="paused">Paused</option>
              </Select>
            </label>
            <small id={helpId + '-mode'}>
              Strict uses your chosen destination. Flexible lets you allow funds
              to stay in the source vault or move in the reverse direction.
              Paused stops new automatic transfers.
            </small>
          </div>
          {draft.mode !== 'paused' && (
            <>
              <div className="p02-form-grid">
                <div className="p02-field-with-help">
                  <label>
                    Source chain
                    <Select
                      aria-describedby={helpId + '-source'}
                      value={draft.source}
                      onChange={(e) => {
                        const source = Number(e.target.value);
                        change({
                          source,
                          destination: d.routes.find(
                            (r) => r.chainId !== source,
                          )!.chainId,
                        });
                      }}
                    >
                      {d.routes.map((route) => (
                        <option
                          key={route.chainId}
                          value={route.chainId}
                          disabled={!sourceChains.includes(route.chainId)}
                        >
                          {chainName(route.chainId)}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <small id={helpId + '-source'}>
                    The network you’re moving USDC from.
                  </small>
                </div>
                <div className="p02-field-with-help">
                  <label>
                    Destination chain
                    <Select
                      aria-describedby={helpId + '-destination'}
                      value={draft.destination}
                      onChange={(e) => {
                        const destination = Number(e.target.value);
                        change({
                          destination,
                          source: d.routes.find(
                            (r) => r.chainId !== destination,
                          )!.chainId,
                        });
                      }}
                    >
                      {d.routes.map((route) => (
                        <option
                          key={route.chainId}
                          value={route.chainId}
                          disabled={
                            !sourceChains.some((id) => id !== route.chainId)
                          }
                        >
                          {chainName(route.chainId)}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <small id={helpId + '-destination'}>
                    USDC goes to your vault on this network, or to your wallet
                    if you don’t have a vault there.
                  </small>
                </div>
                <RouteFields values={draft} change={change} />
              </div>
              {draft.mode === 'flexible' && (
                <>
                  <label className="p02-check">
                    <input
                      type="checkbox"
                      checked={draft.retain}
                      onChange={(e) => change({ retain: e.target.checked })}
                    />
                    Authorize retaining receipts in the source vault as a
                    cheaper alternative
                  </label>
                  <label className="p02-check">
                    <input
                      type="checkbox"
                      checked={Boolean(reverse)}
                      disabled={!sourceChains.includes(draft.destination)}
                      onChange={(e) => {
                        setReverse(
                          e.target.checked
                            ? routeFields(
                                policy?.sources.find(
                                  (r) =>
                                    Number(r.sourceChainId) ===
                                    draft.destination,
                                ),
                              )
                            : undefined,
                        );
                        setReview(undefined);
                      }}
                    />
                    Authorize the reverse route
                  </label>
                  {reverse && (
                    <fieldset>
                      <legend>
                        {chainName(draft.destination)} to{' '}
                        {chainName(draft.source)}
                      </legend>
                      <div className="p02-form-grid">
                        <RouteFields
                          values={reverse}
                          change={(value) => {
                            setReverse({ ...reverse, ...value });
                            setReview(undefined);
                          }}
                        />
                      </div>
                    </fieldset>
                  )}
                </>
              )}
            </>
          )}
          <button
            type="button"
            className="p02-secondary"
            disabled={action.busy}
            onClick={() => void reviewDraft()}
          >
            Review policy
          </button>
          {review && (
            <div className="p02-review">
              <h3>Policy revision review</h3>
              {review.entries.length ? (
                review.entries.map(({ rule, preview }) => (
                  <div
                    className="p02-policy-preview"
                    key={rule.sourceChainId.toString()}
                  >
                    <Flow
                      source={Number(rule.sourceChainId)}
                      destination={Number(rule.destinationChainId)}
                    />
                    <dl className="p02-summary">
                      <div>
                        <dt>Maximum fee</dt>
                        <dd>{usd(rule.maximumFee)}</dd>
                      </div>
                      <div>
                        <dt>Minimum payout</dt>
                        <dd>{usd(rule.minimumNet)}</dd>
                      </div>
                      <div>
                        <dt>Expires</dt>
                        <dd>{when(rule.expiresAt)}</dd>
                      </div>
                      {preview.net !== undefined && (
                        <div>
                          <dt>Preview net</dt>
                          <dd>{usd(preview.net)}</dd>
                        </div>
                      )}
                      {preview.fee !== undefined && (
                        <div>
                          <dt>Preview fee</dt>
                          <dd>{usd(preview.fee)}</dd>
                        </div>
                      )}
                    </dl>
                    <p>{preview.explanation}</p>
                  </div>
                ))
              ) : (
                <p>
                  No new automatic Sweeps can open under this revision. Already
                  committed payouts continue.
                </p>
              )}
              <p>
                Revision {(BigInt(review.revision) + 1n).toString()} applies to
                new intents after confirmation and publication. The current
                commit, if any, remains payable.
              </p>
              <SignButton
                wallet={wallet}
                chain={chain}
                disabled={action.busy}
                confirm={() => void savePolicy()}
              >
                Save policy
              </SignButton>
            </div>
          )}
        </div>
      )}
      {!sourceChains.length &&
        vaults?.every((item) => item.binding === null) && (
          <p>
            Open a vault before setting up rebalancing.{' '}
            <a href="/treasury/vaults/new">Add a vault</a>
          </p>
        )}
      {!sourceChains.length && vaults?.some((item) => item.error) && (
        <Notice alert>
          Tidepool could not verify a source vault.{' '}
          <button
            type="button"
            className="p02-text-button"
            onClick={refreshVaults}
          >
            Retry vault reads
          </button>
        </Notice>
      )}
      {!vaults && <Notice>Checking for a source vault…</Notice>}
      {!!sourceChains.length && record === null && (
        <p>
          Save payment settings for a vault before setting up rebalancing.{' '}
          <a href={`/treasury/vaults/${sourceChains[0]}`}>Configure vault</a>
        </p>
      )}
      {!!sourceChains.length && record === undefined && (
        <Notice alert={!!settingsError}>
          {settingsError
            ? 'Payment settings are unavailable.'
            : 'Checking payment settings…'}
          {settingsError && (
            <button
              type="button"
              className="p02-text-button"
              onClick={refreshAcceptance}
            >
              Retry payment settings
            </button>
          )}
        </Notice>
      )}
      <Receipt action={action} />
      <a className="p02-inline-link" href={`/pools/${d.pool.poolId}`}>
        <CirclePlus size={17} />
        Provide liquidity separately
      </a>
    </Panel>
  );
}

type Preference = {
  revision: string;
  destinations: number[];
  retain: boolean;
  rulesDigest: Hex;
};
function savedPreference(
  key: string,
  chainIds: number[],
): Preference | undefined {
  try {
    const value = JSON.parse(
      localStorage.getItem(key) ?? 'null',
    ) as Preference | null;
    if (
      value &&
      /^[1-9]\d{0,77}$/.test(value.revision) &&
      Array.isArray(value.destinations) &&
      value.destinations.every((id) => chainIds.includes(id)) &&
      typeof value.retain === 'boolean' &&
      isHash(value.rulesDigest)
    )
      return value;
  } catch {
    /* A later read can always restore the confirmed on-chain revision. */
  }
}

function ruleDigest(
  d: PoolContext['deployment'],
  merchant: PooledMerchant,
  previous: bigint,
  rules: MandateRule[],
) {
  const ordered = rules
    .slice()
    .sort((first, second) =>
      Number(first.sourceChainId - second.sourceChainId),
    );
  return keccak256(
    encodeFunctionData({
      abi: mandates(d).abi,
      functionName: 'setPolicy',
      args: [merchant.merchantId, previous, ordered],
    }),
  );
}

function routeFields(rule: PooledSourceRuleView | undefined): PolicyRouteDraft {
  return {
    floor: formatUsdc(BigInt(rule?.operatingFloor ?? 0)),
    threshold: formatUsdc(BigInt(rule?.accumulationThreshold ?? '50000000')),
    lot: formatUsdc(BigInt(rule?.grossLot ?? '50000000')),
    fee: formatUsdc(BigInt(rule?.maximumFee ?? '500000')),
    hours: '24',
  };
}
const ruleFields = [
  {
    key: 'floor',
    label: 'Source floor (USDC)',
    help: 'Minimum USDC to keep in the source vault after each transfer.',
  },
  {
    key: 'threshold',
    label: 'Trigger amount (USDC)',
    help: 'Available USDC the source vault must reach before Tidepool considers a transfer. Set this at or above the lot amount.',
  },
  {
    key: 'lot',
    label: 'Lot amount (USDC)',
    help: 'USDC taken from the source vault per transfer, including fees.',
  },
  {
    key: 'fee',
    label: 'Maximum fee (USDC)',
    help: 'Most you’ll pay in fees per transfer. Tidepool waits if the fee is higher.',
  },
  {
    key: 'hours',
    label: 'Validity (hours)',
    help: 'How long this rule can start new transfers. Enter 1 to 72 hours.',
  },
] as const;
function RouteFields({
  values,
  change,
}: {
  values: PolicyRouteDraft;
  change: (value: Partial<PolicyRouteDraft>) => void;
}) {
  const helpId = useId();
  return ruleFields.map(({ key, label, help }) => (
    <div key={key} className="p02-field-with-help">
      <label>
        {label}
        <input
          aria-describedby={helpId + '-' + key}
          inputMode={key === 'hours' ? 'numeric' : 'decimal'}
          value={values[key]}
          onChange={(e) => change({ [key]: e.target.value })}
        />
      </label>
      <small id={helpId + '-' + key}>{help}</small>
    </div>
  ));
}
