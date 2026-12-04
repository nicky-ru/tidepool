import { useState } from 'react';
import { ArrowRight, Scale } from 'lucide-react';
import { parseUsdc } from '@reactive402/shared';
import {
  pooledAbis,
  pooledMatchId,
  pooledQuoteDigest,
  treasuryIntentTypedData,
  type PooledQuoteView,
  type PooledMatchTerms,
  type TreasuryIntentLimits,
} from '@reactive402/shared/pooled';
import {
  encodeFunctionData,
  hashTypedData,
  isAddressEqual,
  toHex,
  verifyTypedData,
  zeroHash,
  type Hex,
} from 'viem';
import {
  chainName,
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
    const gross = BigInt(input.amount);
    const minNet = BigInt(input.minimumNet);
    const maxFee = BigInt(input.maximumFee);
    const now = BigInt(
      Math.max(Math.floor(Date.now() / 1000), Number(time.timestamp)),
    );
    const qi = view!.quoteInputs;
    const srcSig = view!.signals.find((s) => s.chainId === route.chainId);
    const dstSig = view!.signals.find((s) => s.chainId === destination.chainId);
    const pressure = (dir?: string | null) =>
      dir === 'scarce' ? 1n : dir === 'excess' ? -1n : 0n;
    const rawBps =
      BigInt(qi.automationBps) +
      BigInt(qi.basePoolBps) +
      (pressure(dstSig?.direction) - pressure(srcSig?.direction)) *
        BigInt(qi.scarcityBps);
    const totalBps =
      rawBps < BigInt(qi.minimumTotalBps)
        ? BigInt(qi.minimumTotalBps)
        : rawBps > BigInt(qi.maximumTotalBps)
          ? BigInt(qi.maximumTotalBps)
          : rawBps;
    const totalFee = (gross * totalBps + 9_999n) / 10_000n;
    const operatorFee = (gross * BigInt(qi.automationBps) + 9_999n) / 10_000n;
    const poolFee = totalFee - operatorFee;
    const netCredit = gross - totalFee;
    if (netCredit < minNet || totalFee > maxFee)
      throw new Error(blockedReason('quote_exceeds_limits'));
    const quoteExpiresAt = now + BigInt(qi.quoteSeconds);
    const prepareDeadline = now + BigInt(qi.prepareSeconds);
    const limits: TreasuryIntentLimits = {
      grossDebitCap: gross,
      minimumNetPayout: minNet,
      maximumTotalFee: maxFee,
      expiresAt: prepareDeadline,
    };
    const baseTerms: PooledMatchTerms = {
      deploymentId: d.deploymentId,
      coordinatorChainId: BigInt(d.coordinator.chainId),
      coordinator: d.coordinator.address,
      poolId: d.pool.poolId,
      merchantId: zeroHash,
      participantId: participant.participantId,
      authorizationKind: 2,
      authorizationDigest: zeroHash,
      intentNonce: BigInt(input.nonce),
      policyRevision: 0n,
      sourceChainId: BigInt(route.chainId),
      sourceRouter: route.router,
      sourceToken: route.token,
      sourceVault: route.correctiveVault,
      sourcePoolVault: route.poolVault,
      sourceOperatingFloor: 0n,
      destinationChainId: BigInt(destination.chainId),
      destinationRouter: destination.router,
      destinationToken: destination.token,
      destinationPoolVault: destination.poolVault,
      destinationRecipient: account,
      operatorRecipient: d.operator,
      grossDebit: gross,
      netCredit,
      operatorFee,
      poolFee,
      quoteExpiresAt,
      prepareDeadline,
    };
    const authorizationDigest = hashTypedData(
      treasuryIntentTypedData(baseTerms, limits),
    );
    const terms: PooledMatchTerms = { ...baseTerms, authorizationDigest };
    const quote: PooledQuoteView = {
      terms: {
        ...terms,
        coordinatorChainId: terms.coordinatorChainId.toString(),
        intentNonce: terms.intentNonce.toString(),
        policyRevision: terms.policyRevision.toString(),
        sourceChainId: terms.sourceChainId.toString(),
        sourceOperatingFloor: terms.sourceOperatingFloor.toString(),
        destinationChainId: terms.destinationChainId.toString(),
        grossDebit: terms.grossDebit.toString(),
        netCredit: terms.netCredit.toString(),
        operatorFee: terms.operatorFee.toString(),
        poolFee: terms.poolFee.toString(),
        quoteExpiresAt: terms.quoteExpiresAt.toString(),
        prepareDeadline: terms.prepareDeadline.toString(),
      },
      limits: {
        grossDebitCap: limits.grossDebitCap.toString(),
        minimumNetPayout: limits.minimumNetPayout.toString(),
        maximumTotalFee: limits.maximumTotalFee.toString(),
        expiresAt: limits.expiresAt.toString(),
      },
      digest: pooledQuoteDigest(terms),
      totalBps: totalBps.toString(),
    };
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
        const coordSigner = await wallet.signer(d.coordinator.chainId, account);
        const hash = await coordSigner.sendTransaction({
          account,
          to: d.coordinator.address,
          data: encodeFunctionData({
            abi: pooledAbis.PooledCoordinator,
            functionName: 'openIntent',
            args: [terms, limits, signature],
          }),
          chain: null,
        });
        const matchId = pooledMatchId(terms);
        setSubmitted(matchId);
        setReview(undefined);
        return hash;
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
