import { openSync, closeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';

import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, isHash, type Address, type Hex } from 'viem';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import {
  checkedDeployment,
  checkPublishedPolicy,
  broadcastStep,
  checkAgentTransaction,
  signStep,
  type SignedStep,
} from './agent-wallet.js';
import {
  setupOrderMessage,
  setupQuoteId,
  type SetupQuote,
} from './agent-checkout.js';
import { agentPreferenceMessage } from './agent-preferences.js';
import {
  resolveAgentRequestRoutes,
  type AgentPlan,
  type AgentRequest as RequestedSetup,
  type AgentAction,
} from './agent-actions.js';

interface Discovery {
  deployment: string;
  preview: string;
  checkout: string;
  fee: { amount: string; chainId: number; asset: Address; payTo: Address };
}
interface JournalState {
  entry: string;
  request: RequestedSetup;
  deployment: PooledDeployment;
  preview: { quote: SetupQuote; plan: AgentPlan };
  checkout: string;
  payment?: { header: string; orderSignature: Hex };
  job?: {
    jobId: Hex;
    accessToken: string;
    paymentReceipt?: { network: string; transaction: string };
  };
  signed: Record<string, SignedStep>;
  pending?: { step: string; proof: { hash?: Hex; signature?: Hex } };
}
type JobStatus = {
  status: unknown;
  plan: AgentPlan;
  action: AgentAction;
};
function env(name: string) {
  const value = process.env[name];
  if (!value) throw Error('Set ' + name);
  return value;
}

export function serviceLink(entry: string, path: string) {
  const url = new URL(path, entry);
  if (
    url.origin !== new URL(entry).origin ||
    url.username ||
    url.password ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('Expected a same-origin HTTPS service link or local loopback');
  return url.href;
}
async function call(
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
  });
}
async function result<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const error = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw Error(
      'Service returned ' + res.status + ' ' + String(error?.error ?? ''),
    );
  }
  return (await res.json()) as T;
}

function checkPreviewBudget(
  plan: AgentPlan,
  deployment: PooledDeployment,
  budgets: Record<string, string>,
) {
  const chains = plan.funding?.chains;
  const expected = [
    ...deployment.routes.map((r) => r.chainId),
    deployment.coordinator.chainId,
  ];
  if (
    !chains ||
    chains.length !== expected.length ||
    expected.some((id) => !chains.some((c) => c.chainId === id))
  )
    throw Error('Missing chain funding estimate');
  for (const chain of chains) {
    const estimate = BigInt(chain.estimatedExecutionFeeWei),
      balance = BigInt(chain.nativeBalanceWei);
    if (estimate < 0n || balance < estimate)
      throw Error(
        'Wallet balance below estimated execution fee on chain ' +
          chain.chainId,
      );
    if (BigInt(budgets[chain.chainId] ?? 0) < estimate)
      throw Error(
        'Gas budget below estimated execution fee on chain ' + chain.chainId,
      );
  }
}

function privateDb(path: string) {
  closeSync(openSync(path, 'a', 0o600));
  return new DatabaseSync(path);
}

export async function runSetup() {
  const account = privateKeyToAccount(env('AGENT_PRIVATE_KEY') as Hex);
  const entry = serviceLink(env('AGENT_ENTRY_URL'), env('AGENT_ENTRY_URL'));
  const request = {
    ...(JSON.parse(env('AGENT_REQUEST_JSON')) as RequestedSetup),
    owner: account.address,
  };
  const budgets = JSON.parse(env('AGENT_GAS_LIMITS_JSON')) as Record<
    string,
    string
  >;
  const rpcs = JSON.parse(process.env.RPC_URLS_JSON ?? '{}') as Record<
    string,
    string
  >;
  const path = env('AGENT_JOURNAL');
  // The separate SQLite lock spans network calls and releases on process death.
  const lock = privateDb(path + '.lock');
  const db = privateDb(path);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    db.exec(
      'CREATE TABLE IF NOT EXISTS run(id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)',
    );
    const saved = db.prepare('SELECT state FROM run WHERE id=1').get();
    let state: JournalState;
    const save = () =>
      db
        .prepare('INSERT OR REPLACE INTO run VALUES(1,?)')
        .run(JSON.stringify(state));
    if (saved) {
      state = JSON.parse(String(saved.state)) as JournalState;
      if (state.entry !== entry || !isDeepStrictEqual(state.request, request))
        throw Error(
          'Journal belongs to a different service, wallet, or request',
        );
    } else {
      const d = await result<Discovery>(await call(entry));
      const deployment = checkedDeployment(
        await result(await call(serviceLink(entry, d.deployment))),
        entry,
      );
      const preview = await result<JournalState['preview']>(
        await call(serviceLink(entry, d.preview), request),
      );
      const { id, ...terms } = preview.quote;
      const base = deployment.routes.find((r) =>
        [31337, 84532].includes(r.chainId),
      );
      const {
        sourceRoute: expectedSource,
        destinationRoute: expectedDestination,
      } = resolveAgentRequestRoutes(deployment, request);
      if (
        !base ||
        d.fee.chainId !== base.chainId ||
        getAddress(d.fee.asset) !== getAddress(base.token) ||
        setupQuoteId(terms, preview.plan) !== id ||
        terms.deploymentId !== deployment.deploymentId ||
        !isDeepStrictEqual(terms.request, request) ||
        preview.plan.sourceChainId !== expectedSource.chainId ||
        preview.plan.destinationChainId !== expectedDestination.chainId ||
        Date.now() / 1000 >= terms.expiresAt ||
        !Number.isSafeInteger(terms.expiresAt) ||
        terms.fee.maxTimeoutSeconds !== 300 ||
        (terms.fee.extra?.assetTransferMethod ?? 'eip3009') !== 'eip3009' ||
        terms.fee.scheme !== 'exact' ||
        terms.fee.amount !== '10000' ||
        d.fee.amount !== '10000' ||
        terms.fee.network !== 'eip155:' + base.chainId ||
        getAddress(terms.fee.payTo) !== getAddress(d.fee.payTo) ||
        getAddress(terms.fee.asset) !== getAddress(base.token) ||
        terms.fee.extra?.endpointId !== 'treasury-setup'
      )
        throw Error('Setup quote differs from discovery or spending terms');
      const expiry = Number(preview.plan.expiresAt);
      if (
        !Number.isSafeInteger(expiry) ||
        expiry > Date.now() / 1000 + 3600 * request.validityHours + 60 ||
        expiry <= Date.now() / 1000
      )
        throw Error('Policy validity outside authorized term');
      state = {
        entry,
        request,
        deployment,
        preview,
        checkout: serviceLink(entry, d.checkout),
        signed: {},
      };
      save();
    }
    checkedDeployment(state.deployment, entry);
    if (
      state.deployment.release !== 'local-v02-001' &&
      process.env.ALLOW_TESTNET_SERVICE !== 'yes'
    )
      throw Error('Set ALLOW_TESTNET_SERVICE=yes for public testnet execution');
    const quote = state.preview.quote;
    if (!state.job) {
      if (!state.payment) {
        checkPreviewBudget(state.preview.plan, state.deployment, budgets);
        if (Date.now() / 1000 >= quote.expiresAt)
          throw Error('Unpaid quote expired; use a fresh journal');
        const res = await call(state.checkout, { quoteId: quote.id });
        if (res.status !== 402) throw Error('Expected x402 challenge');
        const challenge = decodePaymentRequiredHeader(
          res.headers.get('payment-required') ?? '',
        );
        if (
          challenge.x402Version !== 2 ||
          challenge.accepts.length !== 1 ||
          !isDeepStrictEqual(challenge.accepts[0], quote.fee)
        )
          throw Error('Payment challenge changed');
        const client = new x402Client().register(
          quote.fee.network,
          new ExactEvmScheme(account),
        );
        client.setSpendControls({
          allowedAssets: [
            {
              network: quote.fee.network,
              asset: quote.fee.asset,
              maxAmountPerPayment: '10000',
            },
          ],
        });
        const payload = await client.createPaymentPayload(challenge);
        const auth = payload.payload.authorization as {
          nonce: Hex;
          from: Address;
          to: Address;
          value: string;
        };
        if (
          !isHash(auth.nonce) ||
          getAddress(auth.from) !== account.address ||
          getAddress(auth.to) !== getAddress(quote.fee.payTo) ||
          auth.value !== quote.fee.amount
        )
          throw Error('Unexpected payment authorization');
        const orderSignature = await account.signMessage({
          message: setupOrderMessage(
            quote.id,
            quote.fee.network,
            quote.fee.asset,
            auth.nonce,
          ),
        });
        state.payment = {
          orderSignature,
          header: encodePaymentSignatureHeader(payload),
        };
        save();
      }
      const res = await call(
        state.checkout,
        { quoteId: quote.id, orderSignature: state.payment.orderSignature },
        { 'payment-signature': state.payment.header },
      );
      const job = await result<{ jobId: Hex; accessToken: string }>(res);
      const settlement = decodePaymentResponseHeader(
        res.headers.get('payment-response') ?? '',
      );
      if (
        job.jobId !== quote.id ||
        !job.accessToken ||
        !settlement.success ||
        !isHash(settlement.transaction) ||
        settlement.network !== quote.fee.network
      )
        throw Error('Invalid job settlement');
      state.job = {
        jobId: job.jobId,
        accessToken: job.accessToken,
        paymentReceipt: {
          network: settlement.network,
          transaction: settlement.transaction,
        },
      };
      save();
    }
    const jobUrl = state.checkout + '/' + state.job.jobId;
    const headers = { authorization: 'Bearer ' + state.job.accessToken };
    for (let i = 0; i < 16; i++) {
      if (state.pending) {
        const { step, proof } = state.pending;
        if (proof.hash) await broadcastStep(state.signed[step]!, rpcs);
        await result(await call(jobUrl + '/steps/' + step, proof, headers));
        delete state.pending;
        save();
      }
      const status = await result<JobStatus>(
        await call(jobUrl, undefined, headers),
      );
      const { action, plan } = status;
      if (action.kind === 'complete')
        return {
          jobId: state.job.jobId,
          paymentReceipt: state.job.paymentReceipt,
          status: status.status,
          plan,
        };
      if (action.kind === 'signature') {
        const rev = plan.policyRevision;
        if (
          !rev ||
          BigInt(rev) < 1n ||
          (BigInt(rev) !== BigInt(state.preview.plan.expectedRevision) + 1n &&
            rev !== state.preview.plan.policyRevision)
        )
          throw Error('Unexpected preference revision');
        const { merchantId } = derivedPooledMerchant(
          state.deployment.deploymentId,
          account.address,
        );
        const { sourceRoute: source, destinationRoute: destination } =
          resolveAgentRequestRoutes(state.deployment, request);
        let msg: string;
        if (action.step === 'preferences') {
          msg = agentPreferenceMessage({
            deploymentId: state.deployment.deploymentId,
            merchantId,
            owner: account.address,
            policyRevision: rev,
            destinationChainId: destination.chainId,
            expiresAt: state.preview.plan.expiresAt,
          });
          if (msg !== action.message)
            throw Error('Unexpected preference signature request');
        } else if (action.step === 'endpoint') {
          const acceptedChainIds = state.preview.plan.endpointAcceptedChainIds;
          const revision = state.preview.plan.endpointRevision;
          const issuedAt = state.preview.plan.endpointIssuedAt;
          if (
            !revision ||
            !/^[1-9]\d*$/.test(revision) ||
            !issuedAt ||
            !/^(0|[1-9]\d*)$/.test(issuedAt) ||
            !acceptedChainIds ||
            !acceptedChainIds.includes(source.chainId) ||
            new Set(acceptedChainIds).size !== acceptedChainIds.length ||
            acceptedChainIds.some(
              (id) => !state.deployment.routes.some((r) => r.chainId === id),
            )
          )
            throw Error('Unexpected endpoint parameters');
          msg = merchantEndpointMessage({
            deploymentId: state.deployment.deploymentId,
            merchantId,
            endpointId: 'report',
            owner: account.address,
            revision,
            issuedAt,
            expiresAt: state.preview.plan.expiresAt,
            acceptedChainIds,
            treasury: {
              policyRevision: rev,
              destinationsInPreferenceOrder: [destination.chainId],
              allowRetainLocally: false,
            },
          });
          if (msg !== action.message)
            throw Error('Unexpected endpoint signature request');
        } else {
          throw Error('Unexpected signature step');
        }
        await checkPublishedPolicy(
          state.deployment,
          request,
          BigInt(state.preview.plan.expiresAt),
          BigInt(rev),
          rpcs,
        );
        state.pending = {
          step: action.step,
          proof: { signature: await account.signMessage({ message: msg }) },
        };
      } else if (action.kind === 'transaction') {
        await checkAgentTransaction(
          state.deployment,
          request,
          action,
          BigInt(state.preview.plan.expiresAt),
          BigInt(state.preview.plan.expectedRevision),
          rpcs,
        );
        let signed = state.signed[action.step];
        if (!signed) {
          const used = Object.values(state.signed)
            .filter((s) => s.chainId === action.chainId)
            .reduce((a, s) => a + BigInt(s.maximumCost), 0n);
          signed = await signStep(
            account,
            action,
            BigInt(budgets[action.chainId] ?? 0) - used,
            rpcs,
          );
          state.signed[action.step] = signed;
        }
        state.pending = { step: action.step, proof: { hash: signed.hash } };
      } else throw Error('Unknown setup action');
      save();
    }
    throw Error('Workflow did not advance; journal retained');
  } finally {
    db.close();
    lock.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runSetup()
    .then((data) => console.log(JSON.stringify(data, null, 2)))
    .catch((e: unknown) => {
      console.error(e instanceof Error ? e.message : 'Setup failed');
      process.exitCode = 1;
    });
}
