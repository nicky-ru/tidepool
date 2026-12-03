import { Pool } from '@neondatabase/serverless';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  merchantEndpointMessage,
  type SignedMerchantEndpoint,
} from '@reactive402/shared/pooled';
import type { Hex } from 'viem';
import type {
  MerchantPaymentReceipt,
  MerchantReceiptStore,
  ResourceRecord,
} from './store.js';

const reportService = 'Merchant treasury report';

export class PostgresMerchantStore implements MerchantReceiptStore {
  private readonly pool: Pool;
  private ready: Promise<void> | undefined;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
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
    }>(
      `SELECT r.body, r.requirements, p.receipt
       FROM resources r
       JOIN resource_receipts p ON p.id = r.id
       WHERE r.settled = TRUE
       ORDER BY p.recorded_ms DESC
       LIMIT 200`,
    );
    const receipts: MerchantPaymentReceipt[] = [];
    const seen = new Set<string>();
    const targetNetwork = detail ? `eip155:${detail.chainId}` : undefined;
    const targetHash = detail?.hash.toLowerCase();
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
        body.merchantId?.toLowerCase() !== merchantId.toLowerCase() ||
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
        service: reportService,
        chainId,
        transactionHash: hash as MerchantPaymentReceipt['transactionHash'],
        vault: requirements.payTo as MerchantPaymentReceipt['vault'],
        amount: requirements.amount,
      });
      if (detail || receipts.length === 20) break;
    }
    return receipts;
  }

  async loadEndpoint(merchantId: Hex): Promise<SignedMerchantEndpoint> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ record: string }>(
      'SELECT record FROM merchant_endpoints WHERE merchant_id = $1',
      [merchantId.toLowerCase()],
    );
    const row = rows[0];
    if (!row) {
      throw Object.assign(new Error('Endpoint not found'), { code: 'ENOENT' });
    }
    return JSON.parse(row.record) as SignedMerchantEndpoint;
  }

  async saveEndpoint(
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
}
