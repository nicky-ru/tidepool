import { Pool } from '@neondatabase/serverless';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  merchantEndpointMessage,
  type PooledDeployment,
  type PooledMerchant,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import type { Hex } from 'viem';
import {
  validateAgentPreferenceRecord,
  verifyAgentPreferenceSignature,
  type AgentPreference,
  type AgentPreferenceStore,
  type SignedAgentPreferenceRecord,
  type ValidatedAgentPreference,
} from './agent-preferences.js';
import {
  buildOnboardPatch,
  normalizeOnboardV1Row,
  withInProcessKeyLock,
  type AgentSetupStore,
  type CommitAgentSetupStep,
  type CreateAgentSetupJob,
  type CreateOnboardV1Job,
  type OnboardV1Job,
  type OnboardV1Store,
  type StepCommitResult,
  type StoredJob,
  type UpdateOnboardV1Job,
} from './agent-store.js';
import type { EndpointStore } from './pooled-endpoints.js';
import type {
  MerchantPaymentReceipt,
  MerchantReceiptStore,
  ResourceRecord,
} from './store.js';

const reportService = 'Merchant treasury report';
const setupService = 'Tidepool treasury setup';

export interface PgClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  release(): void;
}

export interface PgPoolLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  connect(): Promise<PgClientLike>;
}

export class PostgresMerchantStore
  implements
    MerchantReceiptStore,
    AgentSetupStore,
    EndpointStore,
    OnboardV1Store
{
  private readonly pool: PgPoolLike;
  private ready: Promise<void> | undefined;

  constructor(connectionStringOrPool: string | PgPoolLike) {
    this.pool =
      typeof connectionStringOrPool === 'string'
        ? (new Pool({
            connectionString: connectionStringOrPool,
          }) as unknown as PgPoolLike)
        : connectionStringOrPool;
  }

  private async ensureSchema() {
    this.ready ??= (async () => {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS resources (
          id TEXT PRIMARY KEY,
          body TEXT NOT NULL,
          payload TEXT NOT NULL,
          requirements TEXT NOT NULL,
          settled BOOLEAN NOT NULL DEFAULT FALSE,
          created_ms BIGINT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS resource_receipts (
          id TEXT PRIMARY KEY,
          receipt TEXT NOT NULL,
          recorded_ms BIGINT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS merchant_endpoints (
          merchant_id TEXT PRIMARY KEY,
          revision BIGINT NOT NULL,
          record TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS acceptance_revisions (
          scope TEXT PRIMARY KEY,
          revision BIGINT NOT NULL,
          digest TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_setups (
          id TEXT PRIMARY KEY,
          deployment TEXT NOT NULL,
          quote TEXT NOT NULL,
          plan TEXT NOT NULL,
          token TEXT NOT NULL,
          payment_key TEXT UNIQUE,
          payment_signature TEXT,
          receipt TEXT,
          action TEXT,
          version INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS agent_setup_steps (
          job TEXT NOT NULL,
          step TEXT NOT NULL,
          evidence TEXT NOT NULL,
          chain_receipt TEXT UNIQUE,
          PRIMARY KEY (job, step)
        );
        CREATE TABLE IF NOT EXISTS agent_preferences (
          deployment_id TEXT NOT NULL,
          merchant_id TEXT NOT NULL,
          policy_revision TEXT NOT NULL,
          record TEXT NOT NULL,
          PRIMARY KEY (deployment_id, merchant_id, policy_revision)
        );
        CREATE TABLE IF NOT EXISTS onboard_v1_jobs (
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
          vault_already_existed BOOLEAN NOT NULL DEFAULT FALSE,
          vault_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
          policy_tx_hash TEXT,
          policy_revision TEXT,
          policy_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
          endpoint_published BOOLEAN NOT NULL DEFAULT FALSE,
          response_json TEXT,
          status TEXT NOT NULL,
          last_error TEXT
        );
      `);
    })().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    await this.ready;
  }

  async get(key: string): Promise<ResourceRecord | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{
      body: string;
      payload: string;
      requirements: string;
      settled: boolean;
      receipt: string | null;
    }>(
      `SELECT r.body, r.payload, r.requirements, r.settled, p.receipt
       FROM resources r
       LEFT JOIN resource_receipts p ON p.id = r.id
       WHERE r.id = $1`,
      [key],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      body: row.body,
      payload: JSON.parse(row.payload) as PaymentPayload,
      requirements: JSON.parse(row.requirements) as PaymentRequirements,
      settled: row.settled,
      ...(row.receipt
        ? { receipt: JSON.parse(row.receipt) as SettleResponse }
        : {}),
    };
  }

  async prepare(
    key: string,
    body: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<ResourceRecord> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO resources (id, body, payload, requirements, settled, created_ms)
       VALUES ($1, $2, $3, $4, FALSE, $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        key,
        body,
        JSON.stringify(payload),
        JSON.stringify(requirements),
        Date.now(),
      ],
    );
    return (await this.get(key))!;
  }

  async settled(key: string, receipt?: SettleResponse): Promise<void> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (receipt) {
        await client.query(
          `INSERT INTO resource_receipts (id, receipt, recorded_ms)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO NOTHING`,
          [key, JSON.stringify(receipt), Date.now()],
        );
      }
      await client.query('UPDATE resources SET settled = TRUE WHERE id = $1', [
        key,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async paidReceipts(
    deploymentId: string,
    merchantId: string,
    detail?: { chainId: number; hash: string },
  ): Promise<MerchantPaymentReceipt[]> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{
      body: string;
      requirements: string;
      receipt: string;
      recorded_ms: string;
    }>(
      `SELECT r.body, r.requirements, p.receipt, p.recorded_ms::text AS recorded_ms
       FROM resources r
       JOIN resource_receipts p ON p.id = r.id
       WHERE r.settled = TRUE
       ORDER BY p.recorded_ms DESC
       LIMIT 200`,
    );
    const { rows: setupRows } = await this.pool.query<{
      quote: string;
      receipt: string;
    }>(
      `SELECT quote, receipt
       FROM agent_setups
       WHERE deployment = $1 AND receipt IS NOT NULL
       LIMIT 200`,
      [deploymentId],
    );
    const candidates: Array<{
      service: typeof reportService | typeof setupService;
      observedMs: number;
      requirements: { network?: string; payTo?: string; amount?: string };
      receipt: { success?: boolean; network?: string; transaction?: string };
    }> = [];
    for (const row of rows) {
      let body: {
        schema?: string;
        deploymentId?: string;
        merchantId?: string;
      };
      let requirements: {
        network?: string;
        payTo?: string;
        amount?: string;
      };
      let receipt: {
        success?: boolean;
        network?: string;
        transaction?: string;
      };
      try {
        body = JSON.parse(row.body) as typeof body;
        requirements = JSON.parse(row.requirements) as typeof requirements;
        receipt = JSON.parse(row.receipt) as typeof receipt;
      } catch {
        continue;
      }
      if (
        body.schema !== 'reactive402.merchant-report.v2' ||
        body.deploymentId !== deploymentId ||
        body.merchantId?.toLowerCase() !== merchantId.toLowerCase()
      )
        continue;
      candidates.push({
        service: reportService,
        observedMs: Number(row.recorded_ms) || 0,
        requirements,
        receipt,
      });
    }
    for (const row of setupRows) {
      let quote: {
        deploymentId?: string;
        expiresAt?: number;
        fee?: {
          network?: string;
          payTo?: string;
          amount?: string;
          extra?: {
            deploymentId?: string;
            merchantId?: string;
            endpointId?: string;
          };
        };
      };
      let receipt: {
        success?: boolean;
        network?: string;
        transaction?: string;
      };
      try {
        quote = JSON.parse(row.quote) as typeof quote;
        receipt = JSON.parse(row.receipt) as typeof receipt;
      } catch {
        continue;
      }
      if (
        quote.deploymentId !== deploymentId ||
        quote.fee?.extra?.deploymentId !== deploymentId ||
        quote.fee?.extra?.merchantId?.toLowerCase() !==
          merchantId.toLowerCase() ||
        quote.fee?.extra?.endpointId !== 'treasury-setup'
      )
        continue;
      candidates.push({
        service: setupService,
        observedMs:
          typeof quote.expiresAt === 'number'
            ? (quote.expiresAt - 300) * 1000
            : 0,
        requirements: quote.fee,
        receipt,
      });
    }
    candidates.sort((a, b) => b.observedMs - a.observedMs);
    const receipts: MerchantPaymentReceipt[] = [];
    const seen = new Set<string>();
    const targetNetwork = detail ? `eip155:${detail.chainId}` : undefined;
    const targetHash = detail?.hash.toLowerCase();
    for (const { service, requirements, receipt } of candidates) {
      if (
        receipt.success !== true ||
        typeof receipt.network !== 'string' ||
        receipt.network !== requirements.network
      )
        continue;
      const hash = receipt.transaction?.toLowerCase();
      if (
        !/^eip155:[1-9]\d*$/.test(receipt.network) ||
        !hash ||
        !/^0x[0-9a-f]{64}$/.test(hash) ||
        !requirements.payTo ||
        !/^0x[0-9a-fA-F]{40}$/.test(requirements.payTo) ||
        !requirements.amount ||
        !/^[1-9]\d*$/.test(requirements.amount)
      )
        continue;
      if (
        detail &&
        (receipt.network !== targetNetwork || hash !== targetHash)
      ) {
        continue;
      }
      const chainId = Number(receipt.network.slice(7));
      const dedupeKey = `${receipt.network}:${hash}`;
      if (!Number.isSafeInteger(chainId) || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      receipts.push({
        service,
        chainId,
        transactionHash: hash as MerchantPaymentReceipt['transactionHash'],
        vault: requirements.payTo as MerchantPaymentReceipt['vault'],
        amount: requirements.amount,
      });
      if (detail || receipts.length === 20) break;
    }
    return receipts;
  }

  async load(merchantId: Hex): Promise<SignedMerchantEndpoint | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ record: string }>(
      'SELECT record FROM merchant_endpoints WHERE merchant_id = $1',
      [merchantId.toLowerCase()],
    );
    const row = rows[0];
    return row ? (JSON.parse(row.record) as SignedMerchantEndpoint) : null;
  }

  async save(
    merchantId: Hex,
    record: SignedMerchantEndpoint,
  ): Promise<
    { status: 200; record: SignedMerchantEndpoint } | { status: 409 }
  > {
    await this.ensureSchema();
    const key = merchantId.toLowerCase();
    const revision = BigInt(record.document.revision);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{
        revision: string;
        record: string;
      }>(
        'SELECT revision::text AS revision, record FROM merchant_endpoints WHERE merchant_id = $1 FOR UPDATE',
        [key],
      );
      const existing = rows[0];
      if (existing) {
        const current = JSON.parse(existing.record) as SignedMerchantEndpoint;
        const previous = BigInt(existing.revision);
        if (revision < previous) {
          await client.query('COMMIT');
          return { status: 409 };
        }
        if (revision === previous) {
          const same =
            merchantEndpointMessage(record.document) ===
            merchantEndpointMessage(current.document);
          await client.query('COMMIT');
          return same ? { status: 200, record: current } : { status: 409 };
        }
      }
      await client.query(
        `INSERT INTO merchant_endpoints (merchant_id, revision, record)
         VALUES ($1, $2, $3)
         ON CONFLICT (merchant_id) DO UPDATE
         SET revision = EXCLUDED.revision, record = EXCLUDED.record`,
        [key, revision.toString(), JSON.stringify(record)],
      );
      await client.query('COMMIT');
      return { status: 200, record };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async recordRevision(
    scope: string,
    revision: string,
    digest: string,
  ): Promise<void> {
    await this.ensureSchema();
    const next = BigInt(revision);
    const { rows: cached } = await this.pool.query<{ digest: string }>(
      'SELECT digest FROM acceptance_revisions WHERE scope = $1 AND revision = $2',
      [scope, next.toString()],
    );
    if (cached[0]?.digest === digest) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{
        revision: string;
        digest: string;
      }>(
        'SELECT revision::text AS revision, digest FROM acceptance_revisions WHERE scope = $1 FOR UPDATE',
        [scope],
      );
      const existing = rows[0];
      if (existing) {
        const previous = BigInt(existing.revision);
        if (
          next < previous ||
          (next === previous && existing.digest !== digest)
        ) {
          throw new Error('Merchant endpoint revision replay or conflict');
        }
      }
      await client.query(
        `INSERT INTO acceptance_revisions (scope, revision, digest)
         VALUES ($1, $2, $3)
         ON CONFLICT (scope) DO UPDATE
         SET revision = EXCLUDED.revision, digest = EXCLUDED.digest`,
        [scope, next.toString(), digest],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadJob(id: string, deploymentId: string): Promise<StoredJob | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<StoredJob>(
      `SELECT quote, plan, token, payment_key, payment_signature, receipt, action, version
       FROM agent_setups
       WHERE id = $1 AND deployment = $2`,
      [id, deploymentId],
    );
    const row = rows[0];
    return row ? { ...row, version: Number(row.version) } : null;
  }

  async createJob(params: CreateAgentSetupJob): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO agent_setups (id, deployment, quote, plan, token)
       VALUES ($1, $2, $3, $4, $5)`,
      [params.id, params.deploymentId, params.quote, params.plan, params.token],
    );
  }

  async bindPayment(id: string, key: string, signature: string): Promise<void> {
    await this.ensureSchema();
    try {
      await this.pool.query(
        `UPDATE agent_setups
         SET payment_key = $1, payment_signature = $2
         WHERE id = $3 AND payment_key IS NULL`,
        [key, signature, id],
      );
    } catch (error) {
      // Unique constraint violation on payment_key mirrors SQLite UPDATE OR IGNORE;
      // the caller reloads the job and returns 409 payment_already_bound.
      if ((error as { code?: string })?.code === '23505') return;
      throw error;
    }
  }

  async saveReceipt(id: string, receipt: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `UPDATE agent_setups
       SET receipt = $1
       WHERE id = $2 AND receipt IS NULL`,
      [receipt, id],
    );
  }

  async setActionIfEmpty(
    id: string,
    version: number,
    action: string,
  ): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.pool.query(
      `UPDATE agent_setups
       SET action = $1
       WHERE id = $2 AND version = $3 AND action IS NULL`,
      [action, id, version],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getStepEvidence(jobId: string, step: string): Promise<string | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ evidence: string }>(
      'SELECT evidence FROM agent_setup_steps WHERE job = $1 AND step = $2',
      [jobId, step],
    );
    return rows[0]?.evidence ?? null;
  }

  async commitStep(params: CommitAgentSetupStep): Promise<StepCommitResult> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT version FROM agent_setups WHERE id = $1 FOR UPDATE',
        [params.jobId],
      );
      const { rows: existingRows } = await client.query<{ evidence: string }>(
        'SELECT evidence FROM agent_setup_steps WHERE job = $1 AND step = $2',
        [params.jobId, params.step],
      );
      const existing = existingRows[0];
      if (existing) {
        if (existing.evidence !== params.evidence) {
          await client.query('ROLLBACK');
          return 'conflict_evidence';
        }
        await client.query('COMMIT');
        return 'idempotent';
      }
      const inserted = await client.query(
        `INSERT INTO agent_setup_steps (job, step, evidence, chain_receipt)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [params.jobId, params.step, params.evidence, params.chainReceipt],
      );
      if ((inserted.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return 'receipt_already_claimed';
      }
      const locked = await client.query(
        `UPDATE agent_setups
         SET plan = $1, action = NULL, version = version + 1
         WHERE id = $2 AND version = $3`,
        [params.updatedPlan, params.jobId, params.expectedVersion],
      );
      if ((locked.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return 'job_changed';
      }
      await client.query('COMMIT');
      return 'committed';
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  preferenceStore(): AgentPreferenceStore {
    return {
      publish: async (
        document: AgentPreference,
        signature: Hex,
      ): Promise<void> => {
        await verifyAgentPreferenceSignature(document, signature);
        await this.ensureSchema();
        await this.pool.query(
          `INSERT INTO agent_preferences (deployment_id, merchant_id, policy_revision, record)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (deployment_id, merchant_id, policy_revision) DO UPDATE
           SET record = EXCLUDED.record`,
          [
            document.deploymentId.toLowerCase(),
            document.merchantId.toLowerCase(),
            document.policyRevision,
            JSON.stringify({ document, signature }),
          ],
        );
      },
      read: async (
        deployment: PooledDeployment,
        merchant: PooledMerchant,
        revision: bigint,
        now: bigint,
      ): Promise<ValidatedAgentPreference | null> => {
        await this.ensureSchema();
        const { rows } = await this.pool.query<{ record: string }>(
          `SELECT record FROM agent_preferences
           WHERE deployment_id = $1 AND merchant_id = $2 AND policy_revision = $3`,
          [
            deployment.deploymentId.toLowerCase(),
            merchant.merchantId.toLowerCase(),
            revision.toString(),
          ],
        );
        const row = rows[0];
        if (!row) return null;
        return validateAgentPreferenceRecord(
          JSON.parse(row.record) as SignedAgentPreferenceRecord,
          deployment,
          merchant,
          revision,
          now,
        );
      },
    };
  }

  async loadOnboardV1Job(paymentKey: string): Promise<OnboardV1Job | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<Record<string, unknown>>(
      'SELECT * FROM onboard_v1_jobs WHERE payment_key = $1',
      [paymentKey],
    );
    return rows[0] ? normalizeOnboardV1Row(rows[0]) : null;
  }

  async createOrGetOnboardV1Job(
    params: CreateOnboardV1Job,
  ): Promise<{ job: OnboardV1Job; conflict: boolean }> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO onboard_v1_jobs (
         payment_key, deployment, request_hash, merchant_id, owner_address,
         source_chain_id, destination_chain_id, payment_signature,
         payment_requirements, source_vault, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (payment_key) DO NOTHING`,
      [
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
      ],
    );
    const job = (await this.loadOnboardV1Job(params.paymentKey))!;
    const conflict =
      job.request_hash !== params.requestHash ||
      job.deployment !== params.deploymentId ||
      job.payment_signature !== params.paymentSignature;
    return { job, conflict };
  }

  async updateOnboardV1Job(
    paymentKey: string,
    patch: UpdateOnboardV1Job,
  ): Promise<void> {
    const { assignments, values } = buildOnboardPatch(patch, false);
    if (!assignments.length) return;
    await this.ensureSchema();
    const setSql = assignments
      .map((col, idx) => `${col} = $${idx + 1}`)
      .join(', ');
    await this.pool.query(
      `UPDATE onboard_v1_jobs SET ${setSql} WHERE payment_key = $${assignments.length + 1}`,
      [...values, paymentKey],
    );
  }

  withRelayerLock<T>(
    chainId: number,
    relayerAddress: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lockKey = `${chainId}:${relayerAddress.toLowerCase()}`;
    return withInProcessKeyLock(lockKey, async () => {
      await this.ensureSchema();
      const client = await this.pool.connect();
      const k1 = chainId | 0;
      const k2 = Number.parseInt(relayerAddress.slice(2, 10), 16) | 0;
      try {
        await client.query('SELECT pg_advisory_lock($1, $2)', [k1, k2]);
        try {
          return await fn();
        } finally {
          await client
            .query('SELECT pg_advisory_unlock($1, $2)', [k1, k2])
            .catch(() => {});
        }
      } finally {
        client.release();
      }
    });
  }
}
