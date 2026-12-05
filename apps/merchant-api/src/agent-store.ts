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

export class SqliteAgentSetupStore implements AgentSetupStore {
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
      ) WHERE receipt IS NOT NULL AND json_valid(quote);`);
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
}
