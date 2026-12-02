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
export interface ResourceStore {
  get(key: string): ResourceRecord | null;
  prepare(
    key: string,
    body: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): ResourceRecord;
  settled(key: string, receipt?: SettleResponse): void;
}
export interface PaidReportReceipt {
  chainId: number;
  transactionHash: `0x${string}`;
  vault: `0x${string}`;
  amount: string;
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
      ) WHERE settled = 1 AND json_valid(body)
    `);
  }
  paidReceipts(
    deploymentId: string,
    merchantId: string,
    detail?: { chainId: number; hash: string },
  ): PaidReportReceipt[] {
    // The original server-generated report identifies the deployment and merchant,
    // even if their signed payment preferences have since expired or changed.
    const rows = this.db
      .prepare(
        `
      SELECT json_extract(p.receipt, '$.network') AS network,
             lower(json_extract(p.receipt, '$.transaction')) AS hash,
             json_extract(r.requirements, '$.payTo') AS vault,
             json_extract(r.requirements, '$.amount') AS amount
      FROM resources r JOIN resource_receipts p ON p.id = r.id
      WHERE r.settled = 1 AND json_valid(r.body)
        AND json_extract(r.body, '$.deploymentId') = ?
        AND json_extract(r.body, '$.merchantId') = ?
        AND json_extract(r.body, '$.schema') = 'reactive402.merchant-report.v2'
        AND json_type(p.receipt, '$.success') = 'true'
        AND json_extract(p.receipt, '$.network') = json_extract(r.requirements, '$.network')
        ${detail ? "AND json_extract(p.receipt, '$.network') = ? AND lower(json_extract(p.receipt, '$.transaction')) = ?" : ''}
      ORDER BY p.rowid DESC
    `,
      )
      .iterate(
        deploymentId,
        merchantId,
        ...(detail
          ? [`eip155:${detail.chainId}`, detail.hash.toLowerCase()]
          : []),
      );
    const receipts: PaidReportReceipt[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const { network, hash, vault, amount } = row;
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
        chainId,
        transactionHash: hash as PaidReportReceipt['transactionHash'],
        vault: vault as PaidReportReceipt['vault'],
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
