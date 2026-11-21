import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
export function responseKey(payload: PaymentPayload) {
  return createHash('sha256')
    .update(
      JSON.stringify([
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
}
export interface ResourceStore {
  get(key: string): ResourceRecord | null;
  prepare(
    key: string,
    body: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): ResourceRecord;
  settled(key: string): void;
}
export class SqliteResourceStore implements ResourceStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS resources(id TEXT PRIMARY KEY,body TEXT NOT NULL,payload TEXT NOT NULL,requirements TEXT NOT NULL,settled INTEGER NOT NULL DEFAULT 0);',
    );
  }
  get(key: string): ResourceRecord | null {
    const row = this.db.prepare('SELECT * FROM resources WHERE id=?').get(key);
    return row
      ? {
          body: String(row.body),
          payload: JSON.parse(String(row.payload)) as PaymentPayload,
          requirements: JSON.parse(
            String(row.requirements),
          ) as PaymentRequirements,
          settled: row.settled === 1,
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
  settled(key: string) {
    this.db.prepare('UPDATE resources SET settled=1 WHERE id=?').run(key);
  }
  close() {
    this.db.close();
  }
}
