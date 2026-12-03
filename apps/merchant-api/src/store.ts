import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
export function responseKey(payload: PaymentPayload, scope = '') {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...(scope ? [scope] : []),
        payload.accepted.network,
        payload.accepted.asset,
        payload.payload.signature,
      ]),
    )
    .digest('hex');
}
export interface ResourceRecord {
  body: string;
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  settled: boolean;
  receipt?: SettleResponse;
}
type DurableResult<T> = T | Promise<T>;
export interface ResourceStore {
  get(key: string): DurableResult<ResourceRecord | null>;
  prepare(
    key: string,
    body: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): DurableResult<ResourceRecord>;
  settled(key: string, receipt?: SettleResponse): DurableResult<void>;
}
const reportService = 'Merchant treasury report';
const setupService = 'Tidepool treasury setup';

export interface MerchantPaymentReceipt {
  service?: typeof reportService | typeof setupService;
  chainId: number;
  transactionHash: `0x${string}`;
  vault: `0x${string}`;
  amount: string;
}

export interface MerchantReceiptStore extends ResourceStore {
  paidReceipts(
    deploymentId: string,
    merchantId: string,
    detail?: { chainId: number; hash: string },
  ): DurableResult<MerchantPaymentReceipt[]>;
}

export class SqliteResourceStore implements ResourceStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS resources(id TEXT PRIMARY KEY,body TEXT NOT NULL,payload TEXT NOT NULL,requirements TEXT NOT NULL,settled INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS resource_receipts(id TEXT PRIMARY KEY,receipt TEXT NOT NULL);',
    );
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS report_merchant_scope ON resources(
        json_extract(body, '$.deploymentId'), json_extract(body, '$.merchantId')
      ) WHERE settled = 1 AND json_valid(body);
      CREATE TABLE IF NOT EXISTS report_receipt_times (
        id TEXT PRIMARY KEY, recorded_ms INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS record_report_receipt_time
      AFTER INSERT ON resource_receipts BEGIN
        INSERT INTO report_receipt_times VALUES (NEW.id, unixepoch('subsec') * 1000);
      END;
    `);
  }
  paidReceipts(
    deploymentId: string,
    merchantId: string,
    detail?: { chainId: number; hash: string },
  ): MerchantPaymentReceipt[] {
    const hasSetups = this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_setups'",
      )
      .get();
    // Agent checkout is optional. Its server-created fee identifies the receiving
    // merchant independently of the buyer's request and private setup plan.
    const setupOrders = hasSetups
      ? `
      UNION ALL
      SELECT receipt, json_extract(quote, '$.fee') AS requirements,
             '${setupService}' AS service, rowid AS ordinal,
             (json_extract(quote, '$.expiresAt') - 300) * 1000 AS observed_ms
      FROM agent_setups
      WHERE deployment = :deployment AND receipt IS NOT NULL AND json_valid(quote)
        AND json_extract(quote, '$.deploymentId') = :deployment
        AND json_extract(quote, '$.fee.extra.deploymentId') = :deployment
        AND json_extract(quote, '$.fee.extra.merchantId') = :merchant
        AND json_extract(quote, '$.fee.extra.endpointId') = 'treasury-setup'
    `
      : '';
    // A setup quote lasts five minutes. Its creation time and the recorded
    // report settlement times order mixed histories. Older reports retain
    // their receipt insertion order even when a timestamp is unavailable.
    const rows = this.db
      .prepare(
        `
      WITH orders AS (
        SELECT p.receipt, r.requirements, '${reportService}' AS service,
               p.rowid AS ordinal, t.recorded_ms AS observed_ms
        FROM resources r JOIN resource_receipts p ON p.id = r.id
        LEFT JOIN report_receipt_times t ON t.id = r.id
        WHERE r.settled = 1 AND json_valid(r.body)
          AND json_extract(r.body, '$.deploymentId') = :deployment
          AND json_extract(r.body, '$.merchantId') = :merchant
          AND json_extract(r.body, '$.schema') = 'reactive402.merchant-report.v2'
        ${setupOrders}
      ), payments AS (
        SELECT json_extract(receipt, '$.network') AS network,
               lower(json_extract(receipt, '$.transaction')) AS hash,
               json_extract(requirements, '$.payTo') AS vault,
               json_extract(requirements, '$.amount') AS amount,
               service, ordinal, observed_ms
        FROM orders
        WHERE json_valid(receipt) AND json_type(receipt, '$.success') = 'true'
          AND json_extract(receipt, '$.network') = json_extract(requirements, '$.network')
      )
      SELECT network, hash, vault, amount, service FROM payments
      ${detail ? 'WHERE network = :network AND hash = :hash' : ''}
      WINDOW transfer AS (PARTITION BY network, hash)
      ORDER BY max(observed_ms) OVER transfer DESC,
               coalesce(max(ordinal) FILTER (WHERE service = '${setupService}') OVER transfer,
                        max(ordinal) OVER transfer) DESC,
               network, hash, (service = '${setupService}') DESC, ordinal DESC
    `,
      )
      .iterate({
        deployment: deploymentId,
        merchant: merchantId,
        ...(detail
          ? {
              network: `eip155:${detail.chainId}`,
              hash: detail.hash.toLowerCase(),
            }
          : {}),
      });
    const receipts: MerchantPaymentReceipt[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const { network, hash, vault, amount, service } = row;
      if (
        typeof network !== 'string' ||
        !/^eip155:[1-9]\d*$/.test(network) ||
        typeof hash !== 'string' ||
        !/^0x[0-9a-f]{64}$/.test(hash) ||
        typeof vault !== 'string' ||
        !/^0x[0-9a-fA-F]{40}$/.test(vault) ||
        typeof amount !== 'string' ||
        !/^[1-9]\d*$/.test(amount)
      )
        continue;
      const chainId = Number(network.slice(7));
      const key = network + ':' + hash;
      if (!Number.isSafeInteger(chainId) || seen.has(key)) continue;
      seen.add(key);
      receipts.push({
        service: service === setupService ? setupService : reportService,
        chainId,
        transactionHash: hash as MerchantPaymentReceipt['transactionHash'],
        vault: vault as MerchantPaymentReceipt['vault'],
        amount,
      });
      if (detail || receipts.length === 20) break;
    }
    return receipts;
  }
  get(key: string): ResourceRecord | null {
    const row = this.db
      .prepare(
        'SELECT r.*, p.receipt FROM resources r LEFT JOIN resource_receipts p ON p.id=r.id WHERE r.id=?',
      )
      .get(key);
    return row
      ? {
          body: String(row.body),
          payload: JSON.parse(String(row.payload)) as PaymentPayload,
          requirements: JSON.parse(
            String(row.requirements),
          ) as PaymentRequirements,
          settled: row.settled === 1,
          ...(row.receipt
            ? { receipt: JSON.parse(String(row.receipt)) as SettleResponse }
            : {}),
        }
      : null;
  }
  prepare(
    key: string,
    body: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO resources(id,body,payload,requirements) VALUES(?,?,?,?)',
      )
      .run(key, body, JSON.stringify(payload), JSON.stringify(requirements));
    return this.get(key)!;
  }
  settled(key: string, receipt?: SettleResponse) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (receipt)
        this.db
          .prepare('INSERT OR IGNORE INTO resource_receipts VALUES (?,?)')
          .run(key, JSON.stringify(receipt));
      this.db.prepare('UPDATE resources SET settled=1 WHERE id=?').run(key);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
