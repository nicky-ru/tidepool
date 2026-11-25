import {
  encodeAbiParameters,
  keccak256,
  stringToHex,
  zeroHash,
  type AbiParameterToPrimitiveType,
} from 'viem';
import { matchFields, intentFields } from './fields.js';
export { pooledAbis } from './abis.js';

export function rpcLogRangeLimit(error: unknown) {
  if (typeof error !== 'object' || error === null || !('details' in error))
    return undefined;
  const { details } = error;
  const limit =
    typeof details === 'string'
      ? /eth_getLogs is limited to a ([1-9][0-9]*) range/i.exec(details)?.[1]
      : undefined;
  return limit === undefined ? undefined : BigInt(limit);
}

const matchTuple = { type: 'tuple', components: matchFields } as const;
export type PooledMatchTerms = AbiParameterToPrimitiveType<typeof matchTuple>;
const tag = (name: string) =>
  keccak256(stringToHex('Reactive402.' + name + '.v2'));
const bytes32 = { type: 'bytes32' } as const;

function termsDigest(name: string, terms: PooledMatchTerms) {
  return keccak256(
    encodeAbiParameters([bytes32, matchTuple], [tag(name), terms]),
  );
}

export function pooledMatchId(terms: PooledMatchTerms) {
  return termsDigest('Match', terms);
}

export function pooledQuoteDigest(terms: PooledMatchTerms) {
  return termsDigest('Quote', { ...terms, authorizationDigest: zeroHash });
}

export function standingAuthorizationDigest(terms: PooledMatchTerms) {
  return keccak256(
    encodeAbiParameters(
      [bytes32, bytes32],
      [tag('PolicyIntent'), pooledQuoteDigest(terms)],
    ),
  );
}

export interface TreasuryIntentLimits {
  grossDebitCap: bigint;
  minimumNetPayout: bigint;
  maximumTotalFee: bigint;
  expiresAt: bigint;
}

export function treasuryIntentTypedData(
  terms: PooledMatchTerms,
  limits: TreasuryIntentLimits,
) {
  if (terms.authorizationKind !== 0 && terms.authorizationKind !== 2)
    throw new Error('Expected a manually signed intent');
  if (
    terms.grossDebit <= 0n ||
    terms.netCredit <= 0n ||
    terms.grossDebit !== terms.netCredit + terms.operatorFee + terms.poolFee ||
    terms.grossDebit > limits.grossDebitCap ||
    terms.netCredit < limits.minimumNetPayout ||
    terms.operatorFee + terms.poolFee > limits.maximumTotalFee ||
    terms.quoteExpiresAt > terms.prepareDeadline ||
    terms.prepareDeadline > limits.expiresAt
  )
    throw new Error('Terms exceed the authorized amount, fees or validity');
  const {
    deploymentId,
    coordinatorChainId,
    coordinator,
    merchantId,
    poolId,
    participantId,
    authorizationKind,
    sourceChainId,
    sourceToken,
    sourceVault,
    destinationChainId,
    destinationToken,
    destinationRecipient,
    intentNonce,
  } = terms;
  return {
    domain: {
      name: 'Reactive402 Treasury Intent',
      version: '2',
      chainId: sourceChainId,
      verifyingContract: terms.sourceRouter,
    },
    types: { TreasuryIntent: intentFields },
    primaryType: 'TreasuryIntent',
    message: {
      deploymentId,
      coordinatorChainId,
      coordinator,
      merchantId,
      poolId,
      participantId,
      authorizationKind,
      sourceChainId,
      sourceToken,
      sourceVault,
      destinationChainId,
      destinationToken,
      destinationRecipient,
      ...limits,
      intentNonce,
      quoteTermsDigest: pooledQuoteDigest(terms),
    },
  } as const;
}
export * from './acceptance.js';
export type * from './read-model.js';
