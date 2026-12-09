import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  PooledDeployment,
  PooledMerchant,
} from '@reactive402/shared/pooled';
import { verifyMessage, type Hex } from 'viem';

export interface AgentPreference {
  deploymentId: Hex;
  merchantId: Hex;
  owner: Hex;
  policyRevision: string;
  destinationChainId: number;
  expiresAt: string;
}

export function agentPreferenceMessage(p: AgentPreference) {
  return JSON.stringify([
    'Tidepool Agent Sweep Preferences v1',
    p.deploymentId.toLowerCase(),
    p.merchantId.toLowerCase(),
    p.owner.toLowerCase(),
    p.policyRevision,
    p.destinationChainId,
    false,
    p.expiresAt,
  ]);
}

function pathFor(
  directory: string,
  deployment: Hex,
  merchant: Hex,
  revision: string,
) {
  return join(
    directory,
    `agent-${deployment.toLowerCase()}-${merchant.toLowerCase()}-${revision}.json`,
  );
}

export interface ValidatedAgentPreference {
  policyRevision: string;
  destinationsInPreferenceOrder: number[];
  allowRetainLocally: false;
}

export interface SignedAgentPreferenceRecord {
  document: AgentPreference;
  signature: Hex;
}

export interface AgentPreferenceStore {
  publish(document: AgentPreference, signature: Hex): Promise<void>;
  read(
    deployment: PooledDeployment,
    merchant: PooledMerchant,
    revision: bigint,
    now: bigint,
  ): Promise<ValidatedAgentPreference | null>;
}

export async function verifyAgentPreferenceSignature(
  document: AgentPreference,
  signature: Hex,
) {
  if (
    !(await verifyMessage({
      address: document.owner,
      message: agentPreferenceMessage(document),
      signature,
    }).catch(() => false))
  )
    throw new Error('Invalid agent preference signature');
}

export async function validateAgentPreferenceRecord(
  record: SignedAgentPreferenceRecord,
  deployment: PooledDeployment,
  merchant: PooledMerchant,
  revision: bigint,
  now: bigint,
): Promise<ValidatedAgentPreference | null> {
  const { document, signature } = record;
  if (
    revision === 0n ||
    document.policyRevision !== revision.toString() ||
    document.deploymentId.toLowerCase() !==
      deployment.deploymentId.toLowerCase() ||
    document.merchantId.toLowerCase() !== merchant.merchantId.toLowerCase() ||
    document.owner.toLowerCase() !== merchant.owner.toLowerCase() ||
    !deployment.routes.some((r) => r.chainId === document.destinationChainId) ||
    !/^[1-9]\d{0,77}$/.test(document.expiresAt) ||
    BigInt(document.expiresAt) <= now ||
    !(await verifyMessage({
      address: merchant.owner,
      signature,
      message: agentPreferenceMessage(document),
    }).catch(() => false))
  )
    return null;
  return {
    policyRevision: document.policyRevision,
    destinationsInPreferenceOrder: [document.destinationChainId],
    allowRetainLocally: false,
  };
}

export async function publishAgentPreference(
  directory: string,
  document: AgentPreference,
  signature: Hex,
) {
  await verifyAgentPreferenceSignature(document, signature);
  const file = pathFor(
    directory,
    document.deploymentId,
    document.merchantId,
    document.policyRevision,
  );
  const temp = file + '.' + randomUUID();
  await writeFile(temp, JSON.stringify({ document, signature }), {
    mode: 0o600,
    flush: true,
  });
  await rename(temp, file);
}

export async function readAgentPreference(
  directory: string,
  deployment: PooledDeployment,
  merchant: PooledMerchant,
  revision: bigint,
  now: bigint,
) {
  let raw: string;
  try {
    raw = await readFile(
      pathFor(
        directory,
        deployment.deploymentId,
        merchant.merchantId,
        revision.toString(),
      ),
      'utf8',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return validateAgentPreferenceRecord(
    JSON.parse(raw) as SignedAgentPreferenceRecord,
    deployment,
    merchant,
    revision,
    now,
  );
}

export class FileAgentPreferenceStore implements AgentPreferenceStore {
  constructor(private readonly directory: string) {}

  publish(document: AgentPreference, signature: Hex): Promise<void> {
    return publishAgentPreference(this.directory, document, signature);
  }

  read(
    deployment: PooledDeployment,
    merchant: PooledMerchant,
    revision: bigint,
    now: bigint,
  ): Promise<ValidatedAgentPreference | null> {
    return readAgentPreference(
      this.directory,
      deployment,
      merchant,
      revision,
      now,
    );
  }
}
