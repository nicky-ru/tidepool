import { useState } from 'react';
import {
  ArrowRight,
  CirclePlus,
  ShoppingBag,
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
  fresh,
  get,
  usd,
  useAction,
  useRead,
  when,
} from './local.js';
import { Corrective } from './Corrective.js';
import { MerchantVaults, type MerchantVaultView } from './MerchantVaults.js';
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
  Buckets,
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
  SignButton,
} from './ui.js';

export function Treasury(context: PoolContext & { correctiveView?: boolean }) {
  const { deployment: d, wallet } = context;
  const correctiveWallet =
    wallet.account &&
    isAddressEqual(wallet.account, d.correctiveParticipant.owner);
  if (context.correctiveView && correctiveWallet)
    return <Corrective {...context} />;
  return (
    <>
      <PageHead
        eyebrow="Participant workspace"
        title="Merchant treasury"
        action={
          correctiveWallet ? (
            <a href="/treasury/corrective">
              Corrective liquidity <ArrowRight size={16} />
            </a>
          ) : undefined
        }
      >
        Track your vaults, accept x402 payments and direct eligible receipts
        across chains.
      </PageHead>
      {!wallet.account ? (
        <Panel title="Connect your merchant wallet" icon={<Wallet size={20} />}>
          <p>
            Connect the wallet that owns your merchant vaults. The same wallet
            can also supply liquidity.
          </p>
          <button type="button" onClick={() => void wallet.connect()}>
            Connect wallet
          </button>
        </Panel>
      ) : (
        <Merchant
          {...context}
          merchant={registeredMerchant(d, wallet.account)}
        />
      )}
    </>
  );
}

function Merchant(context: PoolContext & { merchant: PooledMerchant }) {
  const { deployment: d, wallet, view, merchant } = context;
  const record = useRead(`${d.deploymentId}:${merchant.merchantId}`, () =>
    endpoint(merchant),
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
            return { chainId, binding };
          } catch {
            return {
              chainId,
              error:
                'The canonical vault could not be verified. Retry the chain read.',
            };
          }
        }),
      ),
  );
  const options = useRead(
    record.value
      ? `${d.deploymentId}:${merchant.merchantId}:${record.value.document.revision}`
      : undefined,
    () => get<AcceptanceView>(`/merchants/${merchant.merchantId}/accepts`),
  );
  const acceptance =
    options.value?.deploymentId === d.deploymentId &&
    options.value?.merchantId === merchant.merchantId &&
    options.value.revision === record.value?.document.revision
      ? options.value
      : undefined;
  const policy = view?.policies.find(
    (p) => p.merchantId === merchant.merchantId,
  );
  const intents = (view?.intents ?? [])
    .filter((i) => i.terms.merchantId === merchant.merchantId)
    .reverse();
  const items = d.routes.map((route) => {
    const binding = vaults.value?.find(
      ({ chainId }) => chainId === route.chainId,
    )?.binding;
    const ready = acceptance?.readiness.find(
      (r) => r.chainId === route.chainId,
    );
    const floor = policy?.sources.find(
      (s) => Number(s.sourceChainId) === route.chainId,
    )?.operatingFloor;
    return {
      chainId: route.chainId,
      free: binding?.free.toString() ?? null,
      reserved: binding?.reserved.toString() ?? null,
      status:
        binding === null
          ? 'Vault unopened'
          : options.error || !ready
            ? 'Acceptance unavailable'
            : !ready.accepted
              ? 'Inactive'
              : ready.observation
                ? 'Accepting'
                : 'Route unavailable',
      ...(floor ? { floor } : {}),
      observation: binding?.observation ?? null,
    };
  });
  const active = intents.find(
    (i) => !['COMPLETED', 'CANCELLED'].includes(i.status),
  );
  const quote = policy?.evaluations.find((q) => 'quote' in q);
  return (
    <>
      <Panel title="Your merchant balances" icon={<Wallet size={21} />}>
        <p className="p02-panel-subtitle">
          Merchant <Reference value={merchant.merchantId} /> · wallet{' '}
          <Reference value={wallet.account!} />
        </p>
        <Buckets items={items} entity="merchant balance" />
        <MerchantVaults
          deployment={d}
          wallet={wallet}
          merchant={merchant}
          vaults={vaults.value}
          refresh={() => {
            vaults.refresh();
            options.refresh();
          }}
        />
        {active ? (
          <Flow
            source={active.terms.sourceChainId}
            destination={active.terms.destinationChainId}
          >
            <Chip>
              {active.status === 'COMMITTED'
                ? 'Committed · awaiting payout'
                : active.status.toLowerCase()}
            </Chip>
            <a
              className="p02-inline-link"
              href={`/treasury/intents/${active.matchId}`}
            >
              Inspect intent
            </a>
          </Flow>
        ) : quote && 'quote' in quote ? (
          <Flow
            source={quote.sourceChainId}
            destination={quote.quote.terms.destinationChainId}
          >
            <span>
              Next eligible lot · {usd(quote.quote.terms.netCredit)} net
            </span>
          </Flow>
        ) : null}
        {intents
          .filter((i) => i.destination === 'COMMITTED_UNPAID')
          .map((i) => (
            <div className="p02-entitlement" key={i.matchId}>
              Claimable entitlement on {chainName(i.terms.destinationChainId)} ·{' '}
              {usd(i.terms.netCredit)}{' '}
              <a href={`/treasury/intents/${i.matchId}`}>View payout</a>
            </div>
          ))}
      </Panel>
      <div className="p02-two-col">
        <Acceptance
          {...context}
          record={record.value}
          readError={record.error ?? options.error}
          acceptance={acceptance}
          vaults={vaults.value}
          refreshAcceptance={() => {
            record.refresh();
            options.refresh();
          }}
        />
        <Policy
          {...context}
          policy={policy}
          record={record.value}
          vaults={vaults.value}
          refreshAcceptance={() => {
            record.refresh();
            options.refresh();
          }}
        />
      </div>
      <Panel title="Treasury intents">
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
                    {intent.status.toLowerCase()}
                  </Chip>
                </header>
                <p>
                  {usd(intent.terms.grossDebit)} gross ·{' '}
                  {usd(intent.terms.netCredit)} net
                </p>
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
              ? 'No matching treasury intents have been observed.'
              : 'Treasury intent history is unavailable.'}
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
}: MerchantContext & {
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
    : (review?.chains[0] ?? available[0] ?? d.routes[0]!.chainId);
  const action = useAction(d, wallet.account, 'acceptance', () => {
    refreshAcceptance();
    refresh();
  });
  const accepted = record?.document.acceptedChainIds ?? [];
  return (
    <Panel title="Payment acceptance" icon={<ShoppingBag size={21} />}>
      <p>
        Receive x402 payments directly into your merchant vaults. Treasury
        automation can be paused while acceptance stays active.
      </p>
      {readError && (
        <Notice alert>
          Payment readiness unavailable.{' '}
          <button
            type="button"
            className="p02-text-button"
            onClick={refreshAcceptance}
          >
            Retry payment options
          </button>
        </Notice>
      )}
      <dl className="p02-summary">
        <div>
          <dt>Onboarding</dt>
          <dd>
            {acceptance?.accepts.length
              ? 'Ready'
              : record === null || (acceptance && !acceptance.accepts.length)
                ? 'Setup required'
                : 'Read unavailable'}
          </dd>
        </div>
        <div>
          <dt>Acceptance revision</dt>
          <dd>{record?.document.revision ?? '—'}</dd>
        </div>
        {record && (
          <div>
            <dt>Configuration expires</dt>
            <dd>{when(record.document.expiresAt)}</dd>
          </div>
        )}
      </dl>
      <div className="p02-route-options">
        {d.routes.map((route) => {
          const option = acceptance?.accepts.find(
            (a) => a.network === `eip155:${route.chainId}`,
          );
          const binding = vaults?.find(
            (item) => item.chainId === route.chainId,
          )?.binding;
          return (
            <div key={route.chainId}>
              <ChainTag id={route.chainId} />
              <p>
                {option
                  ? `${usd(option.amount)} · exact`
                  : accepted.includes(route.chainId)
                    ? 'Configured · not currently advertised'
                    : 'Not accepting'}
              </p>
              {binding && (
                <span>
                  Vault <Reference value={binding.vault.address} />
                </span>
              )}
              {option && (
                <span>
                  Asset <Reference value={option.asset} />
                </span>
              )}
            </div>
          );
        })}
      </div>
      {!!acceptance?.accepts.length && (
        <a
          className="p02-inline-link"
          href={`${api}/merchants/${merchant.merchantId}/report`}
        >
          Open x402 report <ArrowRight size={16} />
        </a>
      )}
      {chains === undefined ? (
        <button
          type="button"
          onClick={() => setChains(accepted)}
          disabled={
            record === undefined || (!available.length && !accepted.length)
          }
        >
          Edit payment chains
        </button>
      ) : (
        <div className="p02-form">
          <fieldset>
            <legend>Acceptance chains</legend>
            {d.routes.map((route) => (
              <label className="p02-check" key={route.chainId}>
                <input
                  type="checkbox"
                  checked={chains.includes(route.chainId)}
                  disabled={
                    !available.includes(route.chainId) &&
                    !chains.includes(route.chainId)
                  }
                  onChange={(event) => {
                    setReview(undefined);
                    setChains(
                      event.target.checked
                        ? [...chains, route.chainId]
                        : chains.filter((id) => id !== route.chainId),
                    );
                  }}
                />
                {chainName(route.chainId)}
              </label>
            ))}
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
            Review acceptance
          </button>
          {review && (
            <div className="p02-review">
              <h3>Payment configuration review</h3>
              <p>
                {review.chains.length
                  ? `Accept on ${review.chains.map(chainName).join(' and ')}. Funds settle to the registered merchant vault for each chain.`
                  : 'Disable new payments on both chains.'}{' '}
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
                      await publishEndpoint(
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
                      setReview(undefined);
                      setChains(undefined);
                    },
                  )
                }
              >
                Save acceptance
              </SignButton>
            </div>
          )}
        </div>
      )}
      <Receipt action={action} />
    </Panel>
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
}: MerchantContext & { policy?: PooledPolicyView | undefined }) {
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
    const [freshView, binding] = await Promise.all([
      get<NonNullable<PoolContext['view']>>('/treasury').catch(() => undefined),
      requireMerchant(d, merchant, account),
    ]);
    if (freshView && freshView.deploymentId !== d.deploymentId)
      throw new Error('Live treasury deployment changed.');
    const revision = await binding.coord.readContract({
      ...mandates(d),
      functionName: 'revision',
      args: [merchant.merchantId],
    });
    return {
      ...binding,
      freshView:
        freshView && fresh(freshView, undefined) ? freshView : undefined,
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
          <dd>{policy?.mode ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt>Mandate revision</dt>
          <dd>{policy?.revision ?? 'Unknown'}</dd>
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
          <label>
            Rebalancing mode
            <select
              value={draft.mode}
              onChange={(e) =>
                change({ mode: e.target.value as PolicyDraft['mode'] })
              }
            >
              <option value="strict">Strict destination</option>
              <option value="flexible">Flexible authorization</option>
              <option value="paused">Paused</option>
            </select>
          </label>
          {draft.mode !== 'paused' && (
            <>
              <div className="p02-form-grid">
                <label>
                  Source chain
                  <select
                    value={draft.source}
                    onChange={(e) => {
                      const source = Number(e.target.value);
                      change({
                        source,
                        destination: d.routes.find((r) => r.chainId !== source)!
                          .chainId,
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
                  </select>
                </label>
                <label>
                  Destination chain
                  <select
                    value={draft.destination}
                    onChange={(e) => {
                      const destination = Number(e.target.value);
                      change({
                        destination,
                        source: d.routes.find((r) => r.chainId !== destination)!
                          .chainId,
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
                  </select>
                </label>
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
      {!record && (
        <p>
          Save an acceptance configuration to connect this merchant’s payment
          endpoint.
        </p>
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
  { key: 'floor', label: 'Source floor (USDC)' },
  { key: 'threshold', label: 'Trigger amount (USDC)' },
  { key: 'lot', label: 'Lot amount (USDC)' },
  { key: 'fee', label: 'Maximum fee (USDC)' },
  { key: 'hours', label: 'Validity (hours)' },
] as const;
function RouteFields({
  values,
  change,
}: {
  values: PolicyRouteDraft;
  change: (value: Partial<PolicyRouteDraft>) => void;
}) {
  return ruleFields.map(({ key, label }) => (
    <label key={key}>
      {label}
      <input
        inputMode={key === 'hours' ? 'numeric' : 'decimal'}
        value={values[key]}
        onChange={(e) => change({ [key]: e.target.value })}
      />
    </label>
  ));
}
