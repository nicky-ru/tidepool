import { useState } from 'react';
import { ArrowRight, Scale } from 'lucide-react';
import { parseUsdc } from '@reactive402/shared';
import {
  pooledMatchId,
  pooledQuoteDigest,
  treasuryIntentTypedData,
  type PooledQuoteView,
  type PooledMatchTerms,
  type TreasuryIntentLimits,
} from '@reactive402/shared/pooled';
import {
  hashTypedData,
  isAddressEqual,
  toHex,
  verifyTypedData,
  zeroHash,
  type Hex,
} from 'viem';
import {
  chainName,
  get,
  requireFresh,
  requireRegistry,
  requireRoute,
  usd,
  useAction,
  when,
} from './local.js';
import type { PoolContext } from './PoolPages.js';
import {
  Flow,
  PageHead,
  Panel,
  Receipt,
  Reference,
  Select,
  SignButton,
} from './ui.js';
import { blockedReason } from './treasury-data.js';

function decodeQuote(quote: PooledQuoteView) {
  const wire = quote.terms;
  const terms: PooledMatchTerms = {
    ...wire,
    coordinatorChainId: BigInt(wire.coordinatorChainId),
    intentNonce: BigInt(wire.intentNonce),
    policyRevision: BigInt(wire.policyRevision),
    sourceChainId: BigInt(wire.sourceChainId),
    sourceOperatingFloor: BigInt(wire.sourceOperatingFloor),
    destinationChainId: BigInt(wire.destinationChainId),
    grossDebit: BigInt(wire.grossDebit),
    netCredit: BigInt(wire.netCredit),
    operatorFee: BigInt(wire.operatorFee),
    poolFee: BigInt(wire.poolFee),
    quoteExpiresAt: BigInt(wire.quoteExpiresAt),
    prepareDeadline: BigInt(wire.prepareDeadline),
  };
  const limits: TreasuryIntentLimits = {
    grossDebitCap: BigInt(quote.limits.grossDebitCap),
    minimumNetPayout: BigInt(quote.limits.minimumNetPayout),
    maximumTotalFee: BigInt(quote.limits.maximumTotalFee),
    expiresAt: BigInt(quote.limits.expiresAt),
  };
  return { terms, limits };
}

type Input = {
  sourceChainId: number;
  amount: string;
  minimumNet: string;
  maximumFee: string;
  nonce: Hex;
};

export function Corrective({
  deployment: d,
  wallet,
  view,
  viewError,
  refresh,
}: PoolContext) {
  const account = wallet.account!;
  const [chain, setChain] = useState(d.routes[0]!.chainId);
  const [amount, setAmount] = useState('');
  const [minimum, setMinimum] = useState('');
  const [fee, setFee] = useState('');
  const [review, setReview] = useState<{
    input: Input;
    quote: PooledQuoteView;
  }>();
  const [submitted, setSubmitted] = useState<Hex>();
  const action = useAction(d, account, 'corrective', refresh);
  const participant = d.correctiveParticipant;
  const readQuote = async (input: Input) => {
    requireFresh(view, viewError);
    const { coord, registry } = await requireRegistry(d);
    const [owner, { route }, time] = await Promise.all([
      coord.readContract({
        ...registry,
        functionName: 'correctiveOwner',
        args: [participant.participantId],
      }),
      requireRoute(d, input.sourceChainId),
      coord.getBlock(),
    ]);
    if (
      !isAddressEqual(owner, account) ||
      !isAddressEqual(participant.owner, account)
    )
      throw new Error(
        'This wallet has no live corrective liquidity authorization.',
      );
    const destination = d.routes.find((r) => r.chainId !== route.chainId)!;
    const { quote } = await get<{ quote: PooledQuoteView }>(
      '/treasury/corrective/quote',
      'POST',
      input,
    ).catch((error: unknown) => {
      throw new Error(
        blockedReason(
          error instanceof Error ? error.message : 'quote_unavailable',
        ),
      );
    });
    const { terms, limits } = decodeQuote(quote);
    const now = BigInt(
      Math.max(Math.floor(Date.now() / 1000), Number(time.timestamp)),
    );
    if (
      terms.authorizationKind !== 2 ||
      terms.merchantId !== zeroHash ||
      terms.policyRevision !== 0n ||
      terms.deploymentId !== d.deploymentId ||
      terms.poolId !== d.pool.poolId ||
      terms.coordinatorChainId !== BigInt(d.coordinator.chainId) ||
      !isAddressEqual(terms.coordinator, d.coordinator.address) ||
      terms.participantId !== participant.participantId ||
      terms.intentNonce !== BigInt(input.nonce) ||
      terms.sourceChainId !== BigInt(route.chainId) ||
      !isAddressEqual(terms.sourceVault, route.correctiveVault) ||
      !isAddressEqual(terms.sourceRouter, route.router) ||
      !isAddressEqual(terms.sourceToken, route.token) ||
      !isAddressEqual(terms.sourcePoolVault, route.poolVault) ||
      terms.destinationChainId !== BigInt(destination.chainId) ||
      !isAddressEqual(terms.destinationRouter, destination.router) ||
      !isAddressEqual(terms.destinationPoolVault, destination.poolVault) ||
      !isAddressEqual(terms.destinationToken, destination.token) ||
      !isAddressEqual(terms.destinationRecipient, account) ||
      !isAddressEqual(terms.operatorRecipient, d.operator) ||
      terms.grossDebit !== BigInt(input.amount) ||
      limits.grossDebitCap !== BigInt(input.amount) ||
      limits.minimumNetPayout !== BigInt(input.minimumNet) ||
      limits.maximumTotalFee !== BigInt(input.maximumFee) ||
      quote.digest !== pooledQuoteDigest(terms) ||
      terms.quoteExpiresAt <= now ||
      terms.authorizationDigest !==
        hashTypedData(treasuryIntentTypedData(terms, limits))
    )
      throw new Error(
        'Quote binding or expiry changed. Request a fresh review.',
      );
    return quote;
  };

  async function reviewQuote() {
    await action.run('', chain, async () => {
      const input = {
        sourceChainId: chain,
        amount: parseUsdc(amount).toString(),
        minimumNet: parseUsdc(minimum).toString(),
        maximumFee: parseUsdc(fee).toString(),
        nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
      };
      setReview({ input, quote: await readQuote(input) });
    });
  }
  async function submit() {
    await action.run(
      'Corrective intent opened',
      d.coordinator.chainId,
      async () => {
        if (!review) return;
        const reviewed = review.quote;
        if (
          BigInt(reviewed.terms.quoteExpiresAt) <=
          BigInt(Math.floor(Date.now() / 1000))
        ) {
          setReview(undefined);
          throw new Error(
            'This quote expired. Review a fresh quote before signing.',
          );
        }
        const next = await readQuote(review.input);
        if (
          next.digest !== reviewed.digest ||
          next.terms.authorizationDigest !== reviewed.terms.authorizationDigest
        ) {
          setReview({ input: review.input, quote: next });
          throw new Error(
            'Quote terms or expiry changed. Review the updated authorization before signing.',
          );
        }
        const { terms, limits } = decodeQuote(reviewed);
        const typed = treasuryIntentTypedData(terms, limits);
        const signer = await wallet.signer(chain, account);
        const signature = await signer.signTypedData(typed);
        await wallet.signer(chain, account);
        if (!(await verifyTypedData({ ...typed, address: account, signature })))
          throw new Error('Signature does not match the reviewed account.');
        let response;
        try {
          response = await get<{ transaction: Hex; matchId: Hex }>(
            '/treasury/corrective/submit',
            'POST',
            { digest: terms.authorizationDigest, signature },
          );
        } catch (error) {
          setReview(undefined);
          throw new Error(
            blockedReason(
              error instanceof Error ? error.message : 'quote_unavailable',
            ),
            { cause: error },
          );
        }
        if (response.matchId !== pooledMatchId(terms))
          throw new Error('Returned intent does not match the reviewed quote.');
        setSubmitted(response.matchId);
        setReview(undefined);
        return response.transaction;
      },
    );
  }

  const previous =
    view?.intents.filter(
      (intent) =>
        intent.terms.authorizationKind === 2 &&
        intent.terms.participantId === participant.participantId,
    ) ?? [];
  return (
    <>
      <PageHead eyebrow="Participant workspace" title="Corrective liquidity">
        Review an individually authorized transfer that improves the pool’s
        inventory balance.
      </PageHead>
      <div className="p02-two-col">
        <Panel title="Request a quote" icon={<Scale size={21} />}>
          <p>
            Corrective liquidity uses your separately funded corrective vault.
            The quoted direction must improve available inventory on both
            chains.
          </p>
          <div className="p02-form">
            <label>
              Source chain
              <Select
                value={chain}
                onChange={(e) => {
                  setChain(Number(e.target.value));
                  setReview(undefined);
                }}
              >
                {d.routes.map((r) => (
                  <option key={r.chainId} value={r.chainId}>
                    {chainName(r.chainId)}
                  </option>
                ))}
              </Select>
            </label>
            <label>
              Corrective amount (USDC)
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setReview(undefined);
                }}
              />
            </label>
            <label>
              Minimum proceeds (USDC)
              <input
                inputMode="decimal"
                value={minimum}
                onChange={(e) => {
                  setMinimum(e.target.value);
                  setReview(undefined);
                }}
              />
            </label>
            <label>
              Maximum fee (USDC)
              <input
                inputMode="decimal"
                value={fee}
                onChange={(e) => {
                  setFee(e.target.value);
                  setReview(undefined);
                }}
              />
            </label>
            <button
              type="button"
              className="p02-secondary"
              disabled={action.busy}
              onClick={() => void reviewQuote()}
            >
              Review corrective quote
            </button>
          </div>
          {review && (
            <div className="p02-review">
              <h3>Corrective quote review</h3>
              <Flow
                source={review.quote.terms.sourceChainId}
                destination={review.quote.terms.destinationChainId}
              />
              <dl className="p02-summary">
                <div>
                  <dt>Vault debit</dt>
                  <dd>{usd(review.quote.terms.grossDebit)}</dd>
                </div>
                <div>
                  <dt>Destination proceeds</dt>
                  <dd>{usd(review.quote.terms.netCredit)}</dd>
                </div>
                <div>
                  <dt>Total fee</dt>
                  <dd>
                    {usd(
                      BigInt(review.quote.terms.operatorFee) +
                        BigInt(review.quote.terms.poolFee),
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Quote expires</dt>
                  <dd>{when(review.quote.terms.quoteExpiresAt)}</dd>
                </div>
                <div>
                  <dt>Recipient</dt>
                  <dd>
                    <Reference
                      value={review.quote.terms.destinationRecipient}
                    />
                  </dd>
                </div>
              </dl>
              <SignButton
                wallet={wallet}
                chain={chain}
                disabled={action.busy}
                confirm={() => void submit()}
              >
                Sign corrective intent
              </SignButton>
            </div>
          )}
          <Receipt action={action} />
          {submitted && (
            <a
              className="p02-inline-link"
              href={`/treasury/intents/${submitted}`}
            >
              Inspect corrective intent <ArrowRight size={16} />
            </a>
          )}
        </Panel>
        <Panel title="Corrective intents">
          {previous.length ? (
            <div className="p02-records">
              {previous.map((item) => (
                <article key={item.matchId}>
                  <Flow
                    source={item.terms.sourceChainId}
                    destination={item.terms.destinationChainId}
                  />
                  <p>
                    {usd(item.terms.grossDebit)} gross ·{' '}
                    {item.status.toLowerCase()}
                  </p>
                  <a
                    className="p02-inline-link"
                    href={`/treasury/intents/${item.matchId}`}
                  >
                    Inspect intent <ArrowRight size={16} />
                  </a>
                </article>
              ))}
            </div>
          ) : (
            <p>No corrective intents are indexed for this participant.</p>
          )}
        </Panel>
      </div>
    </>
  );
}
