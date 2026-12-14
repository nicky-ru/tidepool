import {
  encodeAbiParameters,
  keccak256,
  stringToHex,
  zeroHash,
  type AbiParameterToPrimitiveType,
  type Address,
  type Hex,
} from 'viem';
import { matchFields, intentFields } from './fields.js';
export { pooledAbis } from './abis.js';

const logRangePatterns = [
  /eth_getLogs is limited to a ([1-9][0-9]*) range/i,
  /max(?:imum)?\s+block\s+range(?:\s*(?:is|of|:))?\s*([1-9][0-9]*)/i,
  /up to a ([1-9][0-9]*) block range/i,
  /exceeds?\s+max(?:imum)?\s+block\s+range[:\s]+([1-9][0-9]*)/i,
  /block range.*?([1-9][0-9]*)\s*blocks?/i,
] as const;

function matchLogRange(text: string): bigint | undefined {
  for (const pattern of logRangePatterns) {
    const value = pattern.exec(text)?.[1];
    if (value !== undefined) return BigInt(value);
  }
  return undefined;
}

export function rpcLogRangeLimit(error: unknown): bigint | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth <= 4 && current !== null && current !== undefined;
    depth++
  ) {
    if (typeof current === 'string') {
      const match = matchLogRange(current);
      if (match !== undefined) return match;
      break;
    }
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ['details', 'shortMessage', 'message'] as const) {
      const text = record[key];
      if (typeof text === 'string') {
        const match = matchLogRange(text);
        if (match !== undefined) return match;
      }
    }
    current = record.cause;
  }
  return undefined;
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

const sourceRuleFields = [
  { name: 'poolId', type: 'bytes32' },
  { name: 'sourceChainId', type: 'uint256' },
  { name: 'sourceVault', type: 'address' },
  { name: 'destinationChainId', type: 'uint256' },
  { name: 'destinationRecipient', type: 'address' },
  { name: 'operatorRecipient', type: 'address' },
  { name: 'accumulationThreshold', type: 'uint256' },
  { name: 'operatingFloor', type: 'uint256' },
  { name: 'grossLot', type: 'uint256' },
  { name: 'minimumNet', type: 'uint256' },
  { name: 'maximumFee', type: 'uint256' },
  { name: 'expiresAt', type: 'uint256' },
] as const;

const setPolicyFields = [
  { name: 'deploymentId', type: 'bytes32' },
  { name: 'merchant', type: 'bytes32' },
  { name: 'expectedRevision', type: 'uint256' },
  { name: 'rules', type: 'SourceRule[]' },
  { name: 'deadline', type: 'uint256' },
] as const;

export interface MandateSourceRule {
  poolId: Hex;
  sourceChainId: bigint;
  sourceVault: Address;
  destinationChainId: bigint;
  destinationRecipient: Address;
  operatorRecipient: Address;
  accumulationThreshold: bigint;
  operatingFloor: bigint;
  grossLot: bigint;
  minimumNet: bigint;
  maximumFee: bigint;
  expiresAt: bigint;
}

export interface SetPolicyTypedDataInput {
  chainId: number | bigint;
  verifyingContract: Address;
  deploymentId: Hex;
  merchant: Hex;
  expectedRevision: bigint;
  rules: readonly MandateSourceRule[];
  deadline: bigint;
}

export function setPolicyTypedData(input: SetPolicyTypedDataInput) {
  return {
    domain: {
      name: 'Reactive402 Treasury Mandates',
      version: '2',
      chainId: BigInt(input.chainId),
      verifyingContract: input.verifyingContract,
    },
    types: {
      SourceRule: sourceRuleFields,
      SetPolicy: setPolicyFields,
    },
    primaryType: 'SetPolicy',
    message: {
      deploymentId: input.deploymentId,
      merchant: input.merchant,
      expectedRevision: input.expectedRevision,
      rules: [...input.rules],
      deadline: input.deadline,
    },
  } as const;
}
export * from './acceptance.js';
export type * from './read-model.js';
