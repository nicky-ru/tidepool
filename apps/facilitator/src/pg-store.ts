import { Pool } from '@neondatabase/serverless';
import type { SettleResponse } from '@x402/core/types';
import type { SignedMerchantEndpoint } from '@reactive402/shared/pooled';
import type { Address, Hex } from 'viem';
import type {
  CoordinationStore,
  Envelope,
  SponsorshipReceipt,
  TransactionRecord,
} from './store.js';

export class PostgresCoordinationStore implements CoordinationStore {
  private readonly pool: Pool;
  private ready: Promise<void> | undefined;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  private async ensureSchema() {
    this.ready ??= (async () => {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS payments (
          id TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          result TEXT
        );
        CREATE TABLE IF NOT EXISTS nonces (
          sponsor TEXT NOT NULL,
          chain_id INTEGER NOT NULL,
          next_nonce BIGINT NOT NULL,
          PRIMARY KEY (sponsor, chain_id)
        );
        CREATE TABLE IF NOT EXISTS transactions (
          id TEXT PRIMARY KEY REFERENCES payments(id),
          envelope TEXT NOT NULL,
          raw TEXT,
          hash TEXT
        );
        CREATE TABLE IF NOT EXISTS payment_scopes (
          id TEXT PRIMARY KEY REFERENCES payments(id),
          merchant_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sponsorship_receipts (
          chain_id INTEGER NOT NULL,
          tx_hash TEXT NOT NULL,
          payment_id TEXT NOT NULL REFERENCES payments(id),
          block_number TEXT NOT NULL,
          block_hash TEXT NOT NULL,
          native_fee TEXT NOT NULL,
          status TEXT NOT NULL,
          PRIMARY KEY (chain_id, tx_hash)
        );
        CREATE TABLE IF NOT EXISTS rates (
          bucket TEXT PRIMARY KEY,
          window_id BIGINT NOT NULL,
          count INTEGER NOT NULL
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

  async admit(
    key: string,
    fingerprint: string,
    merchantId?: string,
  ): Promise<void> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO payments (id, fingerprint) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [key, fingerprint],
      );
      const { rows } = await client.query<{ fingerprint: string }>(
        'SELECT fingerprint FROM payments WHERE id = $1',
        [key],
      );
      if (rows[0]?.fingerprint !== fingerprint) {
        throw new Error('Authorization conflict');
      }
      if (merchantId) {
        await client.query(
          'INSERT INTO payment_scopes (id, merchant_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
          [key, merchantId],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async assertMatch(key: string, fingerprint: string): Promise<void> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ fingerprint: string }>(
      'SELECT fingerprint FROM payments WHERE id = $1',
      [key],
    );
    if (rows[0] && rows[0].fingerprint !== fingerprint) {
      throw new Error('Authorization conflict');
    }
  }

  async reserve(
    key: string,
    sponsor: Address,
    chainId: number,
    pendingNonce: number,
    envelope: Omit<Envelope, 'nonce'>,
  ): Promise<TransactionRecord> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{
        envelope: string;
        raw: string | null;
        hash: string | null;
        result: string | null;
      }>(
        'SELECT t.envelope, t.raw, t.hash, p.result FROM transactions t JOIN payments p ON p.id = t.id WHERE t.id = $1',
        [key],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        await client.query('COMMIT');
        return {
          key,
          envelope: JSON.parse(row.envelope) as Envelope,
          raw: row.raw as Hex | null,
          hash: row.hash as Hex | null,
          result: row.result
            ? (JSON.parse(row.result) as SettleResponse)
            : null,
        };
      }
      if (!Number.isSafeInteger(pendingNonce) || pendingNonce < 0) {
        throw new Error('Invalid pending nonce');
      }
      const sponsorKey = sponsor.toLowerCase();
      await client.query(
        'INSERT INTO nonces (sponsor, chain_id, next_nonce) VALUES ($1, $2, 0) ON CONFLICT DO NOTHING',
        [sponsorKey, chainId],
      );
      const nonceRows = await client.query<{ next_nonce: string }>(
        'SELECT next_nonce::text AS next_nonce FROM nonces WHERE sponsor = $1 AND chain_id = $2 FOR UPDATE',
        [sponsorKey, chainId],
      );
      const nonce = Math.max(
        Number(nonceRows.rows[0]?.next_nonce ?? 0),
        pendingNonce,
      );
      await client.query(
        `INSERT INTO nonces (sponsor, chain_id, next_nonce)
         VALUES ($1, $2, $3)
         ON CONFLICT (sponsor, chain_id) DO UPDATE
         SET next_nonce = EXCLUDED.next_nonce`,
        [sponsorKey, chainId, nonce + 1],
      );
      const fullEnvelope: Envelope = { ...envelope, nonce };
      await client.query(
        'INSERT INTO transactions (id, envelope) VALUES ($1, $2)',
        [key, JSON.stringify(fullEnvelope)],
      );
      await client.query('COMMIT');
      return {
        key,
        envelope: fullEnvelope,
        raw: null,
        hash: null,
        result: null,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async transaction(key: string): Promise<TransactionRecord | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{
      envelope: string;
      raw: string | null;
      hash: string | null;
      result: string | null;
    }>(
      'SELECT t.envelope, t.raw, t.hash, p.result FROM transactions t JOIN payments p ON p.id = t.id WHERE t.id = $1',
      [key],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      key,
      envelope: JSON.parse(row.envelope) as Envelope,
      raw: row.raw as Hex | null,
      hash: row.hash as Hex | null,
      result: row.result ? (JSON.parse(row.result) as SettleResponse) : null,
    };
  }

  async signed(key: string, raw: Hex, hash: Hex): Promise<TransactionRecord> {
    await this.ensureSchema();
    await this.pool.query(
      'UPDATE transactions SET raw = $1, hash = $2 WHERE id = $3 AND raw IS NULL',
      [raw, hash, key],
    );
    const row = await this.transaction(key);
    if (!row?.raw || !row.hash) {
      throw new Error('Signed transaction persistence failed');
    }
    return row;
  }

  async complete(key: string, result: SettleResponse): Promise<void> {
    if (!result.success) {
      throw new Error('Only successful settlements are cached');
    }
    await this.ensureSchema();
    await this.pool.query(
      'UPDATE payments SET result = $1 WHERE id = $2 AND result IS NULL',
      [JSON.stringify(result), key],
    );
  }

  async result(key: string): Promise<SettleResponse | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ result: string | null }>(
      'SELECT result FROM payments WHERE id = $1',
      [key],
    );
    return rows[0]?.result
      ? (JSON.parse(rows[0].result) as SettleResponse)
      : null;
  }

  async rateLimit(
    bucket: string,
    now: number,
    limit: number,
  ): Promise<boolean> {
    await this.ensureSchema();
    const windowId = Math.floor(now / 60000);
    const { rows } = await this.pool.query<{ count: number }>(
      `INSERT INTO rates (bucket, window_id, count)
       VALUES ($1, $2, 1)
       ON CONFLICT (bucket) DO UPDATE
       SET window_id = EXCLUDED.window_id,
           count = CASE WHEN rates.window_id = EXCLUDED.window_id THEN rates.count + 1 ELSE 1 END
       RETURNING count`,
      [bucket, windowId],
    );
    return Number(rows[0]?.count ?? 0) <= limit;
  }

  async recordSponsorship(key: string, r: SponsorshipReceipt): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO sponsorship_receipts
       (chain_id, tx_hash, payment_id, block_number, block_hash, native_fee, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (chain_id, tx_hash) DO NOTHING`,
      [
        r.chainId,
        r.transactionHash,
        key,
        r.blockNumber,
        r.blockHash,
        r.nativeFee,
        r.status,
      ],
    );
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

  async recordRevision(
    scope: string,
    revision: string,
    digest: string,
  ): Promise<void> {
    await this.ensureSchema();
    const next = BigInt(revision);
    const fast = await this.pool.query<{ digest: string }>(
      'SELECT digest FROM acceptance_revisions WHERE scope = $1 AND revision = $2',
      [scope, next.toString()],
    );
    if (fast.rows[0]?.digest === digest) return;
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
