import type { DatabaseSync } from 'node:sqlite';

export interface StoredJob {
  quote: string;
  plan: string;
  token: string;
  payment_key: string | null;
  payment_signature: string | null;
  receipt: string | null;
  action: string | null;
  version: number;
}

export type StepCommitResult =
  | 'committed'
  | 'idempotent'
  | 'conflict_evidence'
  | 'receipt_already_claimed'
  | 'job_changed';

export interface CreateAgentSetupJob {
  id: string;
  deploymentId: string;
  quote: string;
  plan: string;
  token: string;
}

export interface CommitAgentSetupStep {
  jobId: string;
  step: string;
  evidence: string;
  chainReceipt: string | null;
  updatedPlan: string;
  expectedVersion: number;
}

export interface AgentSetupStore {
  loadJob(id: string, deploymentId: string): Promise<StoredJob | null>;
  createJob(params: CreateAgentSetupJob): Promise<void>;
  bindPayment(id: string, key: string, signature: string): Promise<void>;
  saveReceipt(id: string, receipt: string): Promise<void>;
  setActionIfEmpty(
    id: string,
    version: number,
    action: string,
  ): Promise<boolean>;
  getStepEvidence(jobId: string, step: string): Promise<string | null>;
  commitStep(params: CommitAgentSetupStep): Promise<StepCommitResult>;
}

export interface OnboardV1Job {
  payment_key: string;
  deployment: string;
  request_hash: string;
  merchant_id: string;
  owner_address: string;
  source_chain_id: number;
  destination_chain_id: number;
  payment_signature: string;
  payment_requirements: string;
  payment_receipt: string | null;
  source_vault: string;
  vault_tx_hash: string | null;
  vault_already_existed: boolean;
  vault_confirmed: boolean;
  policy_tx_hash: string | null;
  policy_revision: string | null;
  policy_confirmed: boolean;
  endpoint_published: boolean;
  response_json: string | null;
  status: string;
  last_error: string | null;
}

export interface CreateOnboardV1Job {
  paymentKey: string;
  deploymentId: string;
  requestHash: string;
  merchantId: string;
  ownerAddress: string;
  sourceChainId: number;
  destinationChainId: number;
  paymentSignature: string;
  paymentRequirements: string;
  sourceVault: string;
}

export type UpdateOnboardV1Job = Partial<{
  payment_receipt: string | null;
  source_vault: string;
  vault_tx_hash: string | null;
  vault_already_existed: boolean;
  vault_confirmed: boolean;
  policy_tx_hash: string | null;
  policy_revision: string | null;
  policy_confirmed: boolean;
  endpoint_published: boolean;
  response_json: string | null;
  status: string;
  last_error: string | null;
}>;

export interface OnboardV1Store {
  loadOnboardV1Job(paymentKey: string): Promise<OnboardV1Job | null>;
  createOrGetOnboardV1Job(
    params: CreateOnboardV1Job,
  ): Promise<{ job: OnboardV1Job; conflict: boolean }>;
  updateOnboardV1Job(
    paymentKey: string,
    patch: UpdateOnboardV1Job,
  ): Promise<void>;
  withRelayerLock<T>(
    chainId: number,
    relayerAddress: string,
    fn: () => Promise<T>,
  ): Promise<T>;
}

const onboardPatchFields = [
  'payment_receipt',
  'source_vault',
  'vault_tx_hash',
  'vault_already_existed',
  'vault_confirmed',
  'policy_tx_hash',
  'policy_revision',
  'policy_confirmed',
  'endpoint_published',
  'response_json',
  'status',
  'last_error',
] as const;

export function buildOnboardPatch(
  patch: UpdateOnboardV1Job,
  booleanAsInt: boolean,
) {
  const assignments: string[] = [];
  const values: unknown[] = [];
  for (const field of onboardPatchFields) {
    const value = patch[field];
    if (value === undefined) continue;
    assignments.push(field);
    values.push(
      booleanAsInt && typeof value === 'boolean' ? (value ? 1 : 0) : value,
    );
  }
  return { assignments, values };
}

export function normalizeOnboardV1Row(
  row: Record<string, unknown>,
): OnboardV1Job {
  return {
    ...(row as unknown as OnboardV1Job),
    source_chain_id: Number(row.source_chain_id),
    destination_chain_id: Number(row.destination_chain_id),
    vault_already_existed: Boolean(row.vault_already_existed),
    vault_confirmed: Boolean(row.vault_confirmed),
    policy_confirmed: Boolean(row.policy_confirmed),
    endpoint_published: Boolean(row.endpoint_published),
  };
}

const relayerQueues = new Map<string, Promise<void>>();

export async function withInProcessKeyLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = relayerQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  relayerQueues.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (relayerQueues.get(key) === chained) relayerQueues.delete(key);
  }
}

export class SqliteAgentSetupStore implements AgentSetupStore, OnboardV1Store {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_setups(
        id TEXT PRIMARY KEY, deployment TEXT NOT NULL, quote TEXT NOT NULL,
        plan TEXT NOT NULL, token TEXT NOT NULL, payment_key TEXT UNIQUE,
        payment_signature TEXT, receipt TEXT, action TEXT, version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_setup_steps(
        job TEXT NOT NULL, step TEXT NOT NULL, evidence TEXT NOT NULL,
        chain_receipt TEXT UNIQUE, PRIMARY KEY(job,step)
      );
      CREATE INDEX IF NOT EXISTS agent_setup_receipt_scope ON agent_setups(
        deployment, json_extract(quote, '$.fee.extra.merchantId')
      ) WHERE receipt IS NOT NULL AND json_valid(quote);
      CREATE TABLE IF NOT EXISTS onboard_v1_jobs(
        payment_key TEXT PRIMARY KEY,
        deployment TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        owner_address TEXT NOT NULL,
        source_chain_id INTEGER NOT NULL,
        destination_chain_id INTEGER NOT NULL,
        payment_signature TEXT NOT NULL,
        payment_requirements TEXT NOT NULL,
        payment_receipt TEXT,
        source_vault TEXT NOT NULL,
        vault_tx_hash TEXT,
        vault_already_existed INTEGER NOT NULL DEFAULT 0,
        vault_confirmed INTEGER NOT NULL DEFAULT 0,
        policy_tx_hash TEXT,
        policy_revision TEXT,
        policy_confirmed INTEGER NOT NULL DEFAULT 0,
        endpoint_published INTEGER NOT NULL DEFAULT 0,
        response_json TEXT,
        status TEXT NOT NULL,
        last_error TEXT
      );`);
  }

  async loadJob(id: string, deploymentId: string): Promise<StoredJob | null> {
    const row = this.db
      .prepare('SELECT * FROM agent_setups WHERE id=? AND deployment=?')
      .get(id, deploymentId);
    return row ? (row as unknown as StoredJob) : null;
  }

  async createJob(params: CreateAgentSetupJob): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO agent_setups(id,deployment,quote,plan,token) VALUES(?,?,?,?,?)',
      )
      .run(
        params.id,
        params.deploymentId,
        params.quote,
        params.plan,
        params.token,
      );
  }

  async bindPayment(id: string, key: string, signature: string): Promise<void> {
    this.db
      .prepare(
        'UPDATE OR IGNORE agent_setups SET payment_key=?, payment_signature=? WHERE id=? AND payment_key IS NULL',
      )
      .run(key, signature, id);
  }

  async saveReceipt(id: string, receipt: string): Promise<void> {
    this.db
      .prepare(
        'UPDATE agent_setups SET receipt=? WHERE id=? AND receipt IS NULL',
      )
      .run(receipt, id);
  }

  async setActionIfEmpty(
    id: string,
    version: number,
    action: string,
  ): Promise<boolean> {
    const result = this.db
      .prepare(
        'UPDATE agent_setups SET action=? WHERE id=? AND version=? AND action IS NULL',
      )
      .run(action, id, version);
    return Number(result.changes) > 0;
  }

  async getStepEvidence(jobId: string, step: string): Promise<string | null> {
    const row = this.db
      .prepare('SELECT evidence FROM agent_setup_steps WHERE job=? AND step=?')
      .get(jobId, step);
    return row ? String(row.evidence) : null;
  }

  async commitStep(params: CommitAgentSetupStep): Promise<StepCommitResult> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          'SELECT evidence FROM agent_setup_steps WHERE job=? AND step=?',
        )
        .get(params.jobId, params.step);
      if (existing) {
        if (String(existing.evidence) !== params.evidence) {
          this.db.exec('ROLLBACK');
          return 'conflict_evidence';
        }
        this.db.exec('COMMIT');
        return 'idempotent';
      }
      const inserted = this.db
        .prepare(
          'INSERT OR IGNORE INTO agent_setup_steps(job,step,evidence,chain_receipt) VALUES(?,?,?,?)',
        )
        .run(params.jobId, params.step, params.evidence, params.chainReceipt);
      if (!inserted.changes) {
        this.db.exec('ROLLBACK');
        return 'receipt_already_claimed';
      }
      const locked = this.db
        .prepare(
          'UPDATE agent_setups SET plan=?,action=NULL,version=version+1 WHERE id=? AND version=?',
        )
        .run(params.updatedPlan, params.jobId, params.expectedVersion);
      if (!locked.changes) {
        this.db.exec('ROLLBACK');
        return 'job_changed';
      }
      this.db.exec('COMMIT');
      return 'committed';
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async loadOnboardV1Job(paymentKey: string): Promise<OnboardV1Job | null> {
    const row = this.db
      .prepare('SELECT * FROM onboard_v1_jobs WHERE payment_key=?')
      .get(paymentKey);
    return row ? normalizeOnboardV1Row(row as Record<string, unknown>) : null;
  }

  async createOrGetOnboardV1Job(
    params: CreateOnboardV1Job,
  ): Promise<{ job: OnboardV1Job; conflict: boolean }> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO onboard_v1_jobs(
            payment_key, deployment, request_hash, merchant_id, owner_address,
            source_chain_id, destination_chain_id, payment_signature,
            payment_requirements, source_vault, status
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          params.paymentKey,
          params.deploymentId,
          params.requestHash,
          params.merchantId,
          params.ownerAddress,
          params.sourceChainId,
          params.destinationChainId,
          params.paymentSignature,
          params.paymentRequirements,
          params.sourceVault,
          'payment_bound',
        );
      const job = (await this.loadOnboardV1Job(params.paymentKey))!;
      this.db.exec('COMMIT');
      const conflict =
        job.request_hash !== params.requestHash ||
        job.deployment !== params.deploymentId ||
        job.payment_signature !== params.paymentSignature;
      return { job, conflict };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async updateOnboardV1Job(
    paymentKey: string,
    patch: UpdateOnboardV1Job,
  ): Promise<void> {
    const { assignments, values } = buildOnboardPatch(patch, true);
    if (!assignments.length) return;
    const setSql = assignments.map((col) => `${col}=?`).join(',');
    this.db
      .prepare(`UPDATE onboard_v1_jobs SET ${setSql} WHERE payment_key=?`)
      .run(...(values as (string | number | null)[]), paymentKey);
  }

  withRelayerLock<T>(
    chainId: number,
    relayerAddress: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return withInProcessKeyLock(
      `${chainId}:${relayerAddress.toLowerCase()}`,
      fn,
    );
  }
}
