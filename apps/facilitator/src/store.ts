import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import type { Hex, Address } from 'viem';
export interface Authorization {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}
export function authorization(payload: PaymentPayload): Authorization {
  const a = payload.payload.authorization as Partial<Authorization> | undefined;
  if (
    !a ||
    !/^0x[0-9a-fA-F]{40}$/.test(a.from ?? '') ||
    !/^0x[0-9a-fA-F]{40}$/.test(a.to ?? '') ||
    !/^0x[0-9a-fA-F]{64}$/.test(a.nonce ?? '') ||
    ![a.value, a.validAfter, a.validBefore].every(
      (v) => typeof v === 'string' && /^\d{1,78}$/.test(v),
    )
  )
    throw new Error('Only bounded EIP-3009 authorizations are admitted');
  if (
    typeof payload.payload.signature !== 'string' ||
    !/^0x[0-9a-fA-F]{130}$/.test(payload.payload.signature)
  )
    throw new Error('Only EOA signatures are admitted');
  return a as Authorization;
}
function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
export function paymentIdentity(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): string {
  const a = authorization(payload);
  return digest(
    [
      requirements.network,
      requirements.asset.toLowerCase(),
      a.from.toLowerCase(),
      a.nonce.toLowerCase(),
    ].join(':'),
  );
}
export function paymentFingerprint(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): string {
  const a = authorization(payload);
  return digest(
    JSON.stringify([
      requirements.network,
      requirements.asset.toLowerCase(),
      requirements.payTo.toLowerCase(),
      requirements.amount,
      requirements.extra?.name,
      requirements.extra?.version,
      requirements.extra?.revision,
      ...(requirements.extra?.merchantId
        ? [
            requirements.extra.deploymentId,
            requirements.extra.merchantId,
            requirements.extra.endpointId,
            requirements.maxTimeoutSeconds,
          ]
        : []),
      a.from.toLowerCase(),
      a.to.toLowerCase(),
      a.value,
      a.validAfter,
      a.validBefore,
      a.nonce.toLowerCase(),
      payload.payload.signature,
    ]),
  );
}
export interface Envelope {
  chainId: number;
  nonce: number;
  to: Address;
  data: Hex;
  gas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}
export interface TransactionRecord {
  key: string;
  envelope: Envelope;
  raw: Hex | null;
  hash: Hex | null;
  result: SettleResponse | null;
}
/** Requires serializable transactions and durable writes. A hosted adapter must preserve these semantics. */
type DurableResult<T> = T | Promise<T>;
export interface SponsorshipReceipt {
  chainId: number;
  transactionHash: Hex;
  blockNumber: string;
  blockHash: Hex;
  nativeFee: string;
  status: 'success' | 'reverted';
}
export interface CoordinationStore {
  recordSponsorship?(
    key: string,
    receipt: SponsorshipReceipt,
  ): DurableResult<void>;
  admit(
    key: string,
    fingerprint: string,
    merchantId?: string,
  ): DurableResult<void>;
  assertMatch(key: string, fingerprint: string): DurableResult<void>;
  reserve(
    key: string,
    sponsor: Address,
    chainId: number,
    pendingNonce: number,
    envelope: Omit<Envelope, 'nonce'>,
  ): DurableResult<TransactionRecord>;
  transaction(key: string): DurableResult<TransactionRecord | null>;
  signed(key: string, raw: Hex, hash: Hex): DurableResult<TransactionRecord>;
  complete(key: string, result: SettleResponse): DurableResult<void>;
  result(key: string): DurableResult<SettleResponse | null>;
  rateLimit(bucket: string, now: number, limit: number): DurableResult<boolean>;
}
export class SqliteCoordinationStore implements CoordinationStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;',
    );
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT);
CREATE TABLE IF NOT EXISTS nonces (sponsor TEXT NOT NULL,chain_id INTEGER NOT NULL,next_nonce INTEGER NOT NULL,PRIMARY KEY(sponsor,chain_id));
CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY REFERENCES payments(id),envelope TEXT NOT NULL,raw TEXT,hash TEXT);
CREATE TABLE IF NOT EXISTS payment_scopes (id TEXT PRIMARY KEY REFERENCES payments(id),merchant_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sponsorship_receipts (chain_id INTEGER NOT NULL,tx_hash TEXT NOT NULL,payment_id TEXT NOT NULL REFERENCES payments(id),block_number TEXT NOT NULL,block_hash TEXT NOT NULL,native_fee TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(chain_id,tx_hash));
CREATE TABLE IF NOT EXISTS rates (bucket TEXT PRIMARY KEY,window INTEGER NOT NULL,count INTEGER NOT NULL);`);
  }
  admit(key: string, fingerprint: string, merchantId?: string) {
    const row = this.db
      .prepare('SELECT fingerprint FROM payments WHERE id=?')
      .get(key);
    if (row && row.fingerprint !== fingerprint)
      throw new Error('Authorization conflict');
    this.db
      .prepare('INSERT OR IGNORE INTO payments(id,fingerprint) VALUES(?,?)')
      .run(key, fingerprint);
    const check = this.db
      .prepare('SELECT fingerprint FROM payments WHERE id=?')
      .get(key);
    if (check?.fingerprint !== fingerprint)
      throw new Error('Authorization conflict');
    if (merchantId)
      this.db
        .prepare('INSERT OR IGNORE INTO payment_scopes VALUES (?,?)')
        .run(key, merchantId);
  }
  assertMatch(key: string, fingerprint: string) {
    const row = this.db
      .prepare('SELECT fingerprint FROM payments WHERE id=?')
      .get(key);
    if (row && row.fingerprint !== fingerprint)
      throw new Error('Authorization conflict');
  }
  reserve(
    key: string,
    sponsor: Address,
    chainId: number,
    pendingNonce: number,
    envelope: Omit<Envelope, 'nonce'>,
  ): TransactionRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.transaction(key);
      if (old) {
        this.db.exec('COMMIT');
        return old;
      }
      if (!Number.isSafeInteger(pendingNonce) || pendingNonce < 0)
        throw new Error('Invalid pending nonce');
      const row = this.db
        .prepare('SELECT next_nonce FROM nonces WHERE sponsor=? AND chain_id=?')
        .get(sponsor.toLowerCase(), chainId);
      const nonce = Math.max(Number(row?.next_nonce ?? 0), pendingNonce);
      this.db
        .prepare(
          'INSERT INTO nonces VALUES(?,?,?) ON CONFLICT(sponsor,chain_id) DO UPDATE SET next_nonce=excluded.next_nonce',
        )
        .run(sponsor.toLowerCase(), chainId, nonce + 1);
      this.db
        .prepare('INSERT INTO transactions(id,envelope) VALUES(?,?)')
        .run(key, JSON.stringify({ ...envelope, nonce }));
      this.db.exec('COMMIT');
      return this.transaction(key)!;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  transaction(key: string): TransactionRecord | null {
    const row = this.db
      .prepare(
        'SELECT t.*,p.result FROM transactions t JOIN payments p ON p.id=t.id WHERE t.id=?',
      )
      .get(key);
    if (!row) return null;
    return {
      key,
      envelope: JSON.parse(String(row.envelope)) as Envelope,
      raw: row.raw as Hex | null,
      hash: row.hash as Hex | null,
      result: row.result
        ? (JSON.parse(String(row.result)) as SettleResponse)
        : null,
    };
  }
  signed(key: string, raw: Hex, hash: Hex) {
    this.db
      .prepare(
        'UPDATE transactions SET raw=?,hash=? WHERE id=? AND raw IS NULL',
      )
      .run(raw, hash, key);
    const row = this.transaction(key);
    if (!row?.raw || !row.hash)
      throw new Error('Signed transaction persistence failed');
    return row;
  }
  complete(key: string, result: SettleResponse) {
    if (!result.success)
      throw new Error('Only successful settlements are cached');
    this.db
      .prepare('UPDATE payments SET result=? WHERE id=? AND result IS NULL')
      .run(JSON.stringify(result), key);
  }
  result(key: string) {
    const row = this.db
      .prepare('SELECT result FROM payments WHERE id=?')
      .get(key);
    return row?.result
      ? (JSON.parse(String(row.result)) as SettleResponse)
      : null;
  }
  rateLimit(bucket: string, now: number, limit: number) {
    const window = Math.floor(now / 60000);
    this.db
      .prepare(
        'INSERT INTO rates VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET window=excluded.window,count=CASE WHEN rates.window=excluded.window THEN rates.count+1 ELSE 1 END',
      )
      .run(bucket, window);
    const row = this.db
      .prepare('SELECT count FROM rates WHERE bucket=?')
      .get(bucket);
    return Number(row?.count) <= limit;
  }
  recordSponsorship(key: string, r: SponsorshipReceipt) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO sponsorship_receipts VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        r.chainId,
        r.transactionHash,
        key,
        r.blockNumber,
        r.blockHash,
        r.nativeFee,
        r.status,
      );
  }
  close() {
    this.db.close();
  }
}
