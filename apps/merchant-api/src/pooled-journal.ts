import { DatabaseSync } from 'node:sqlite';
import { rpcLogRangeLimit } from '@reactive402/shared/pooled';
import {
  decodeEventLog,
  isAddressEqual,
  type Abi,
  type Address,
  type Block,
  type ContractEventName,
  type DecodeEventLogReturnType,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem';

export interface Position {
  chainId: number;
  blockNumber: string;
  blockHash: Hex;
  txHash: Hex | null;
  logIndex: number | null;
  timestamp: string;
}
export interface ScopedLog extends Position {
  txHash: Hex;
  logIndex: number;
  emitter: Address;
  data: Hex;
  topics: [Hex, ...Hex[]];
}

export function stringify(value: unknown) {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
}

export function blockPosition(
  chainId: number,
  block: Block<bigint, false, 'latest'>,
): Position {
  return {
    chainId,
    blockNumber: block.number.toString(),
    blockHash: block.hash,
    txHash: null,
    logIndex: null,
    timestamp: block.timestamp.toString(),
  };
}

export function event<A extends Abi, const N extends ContractEventName<A>>(
  row: ScopedLog,
  abi: A,
  eventName: N,
) {
  try {
    const decoded = decodeEventLog({
      abi,
      eventName,
      data: row.data,
      topics: row.topics,
      strict: true,
    });
    return decoded.eventName === eventName
      ? (decoded.args as DecodeEventLogReturnType<A, N>['args'])
      : null;
  } catch {
    return null;
  }
}

export class PooledJournal {
  readonly db: DatabaseSync;
  private readonly logRanges = new Map<number, bigint>();
  constructor(
    path: string,
    readonly release: Hex,
  ) {
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pooled_cursor (release TEXT, chain INTEGER, block TEXT, hash TEXT, PRIMARY KEY(release,chain));
      CREATE TABLE IF NOT EXISTS pooled_logs (release TEXT, chain INTEGER, hash TEXT, idx INTEGER, row TEXT, PRIMARY KEY(release,chain,hash,idx));
      CREATE TABLE IF NOT EXISTS pooled_state (release TEXT, space TEXT, key TEXT, value TEXT, PRIMARY KEY(release,space,key));
      CREATE TABLE IF NOT EXISTS pooled_outbox (release TEXT, id TEXT, status TEXT, value TEXT, updated INTEGER, PRIMARY KEY(release,id));`);
  }

  close() {
    this.db.close();
  }

  get<T>(space: string, key: string) {
    const row = this.db
      .prepare(
        'SELECT value FROM pooled_state WHERE release=? AND space=? AND key=?',
      )
      .get(this.release, space, key);
    return row ? (JSON.parse(String(row.value)) as T) : null;
  }

  set(space: string, key: string, value: unknown) {
    this.db
      .prepare(
        'INSERT INTO pooled_state VALUES (?,?,?,?) ON CONFLICT(release,space,key) DO UPDATE SET value=excluded.value',
      )
      .run(this.release, space, key, stringify(value));
  }

  claim(id: string, value: unknown, now: number) {
    return (
      this.db
        .prepare(
          `INSERT INTO pooled_outbox VALUES (?,?,?,?,?)
      ON CONFLICT(release,id) DO UPDATE SET updated=excluded.updated
      WHERE status='submitting' AND updated < excluded.updated-30000`,
        )
        .run(this.release, id, 'submitting', stringify(value), now).changes ===
      1
    );
  }

  complete(id: string, status: 'mined' | 'failed') {
    this.db
      .prepare('UPDATE pooled_outbox SET status=? WHERE release=? AND id=?')
      .run(status, this.release, id);
  }

  logs(chainId: number, emitter?: Address) {
    return this.db
      .prepare('SELECT row FROM pooled_logs WHERE release=? AND chain=?')
      .all(this.release, chainId)
      .map(({ row }) => JSON.parse(String(row)) as ScopedLog)
      .filter((row) => !emitter || isAddressEqual(row.emitter, emitter))
      .sort((a, b) =>
        BigInt(a.blockNumber) === BigInt(b.blockNumber)
          ? a.logIndex - b.logIndex
          : BigInt(a.blockNumber) < BigInt(b.blockNumber)
            ? -1
            : 1,
      );
  }

  async sync(
    client: PublicClient,
    chainId: number,
    start: bigint,
    addresses: Address[],
    confirmations = 0n,
  ) {
    if ((await client.getChainId()) !== chainId)
      throw new Error('Wrong indexer chain ID');
    const latest = await client.getBlock({ blockTag: 'latest' });
    const tip =
      confirmations === 0n
        ? latest
        : await client.getBlock({ blockNumber: latest.number - confirmations });
    let next = start;
    const previous = this.db
      .prepare(
        'SELECT block,hash FROM pooled_cursor WHERE release=? AND chain=?',
      )
      .get(this.release, chainId);
    if (previous) {
      const block = BigInt(String(previous.block));
      const canonical =
        block <= tip.number &&
        (await client.getBlock({ blockNumber: block })).hash === previous.hash;
      if (!canonical) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db
            .prepare('DELETE FROM pooled_logs WHERE release=? AND chain=?')
            .run(this.release, chainId);
          this.db
            .prepare('DELETE FROM pooled_cursor WHERE release=? AND chain=?')
            .run(this.release, chainId);
          this.db
            .prepare(
              `DELETE FROM pooled_state WHERE release=? AND space IN
            ('view','verified_snapshot','relay_gas','costs')`,
            )
            .run(this.release);
          this.db
            .prepare(
              "UPDATE pooled_outbox SET status='failed' WHERE release=? AND status='submitting'",
            )
            .run(this.release);
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      } else next = block + 1n;
    }
    while (next <= tip.number) {
      const range = this.logRanges.get(chainId) ?? 1000n;
      const last = next + range - 1n;
      const end = last < tip.number ? last : tip.number;
      let logs: Log[];
      try {
        logs = await client.getLogs({
          address: addresses,
          fromBlock: next,
          toBlock: end,
        });
      } catch (error) {
        const limit = rpcLogRangeLimit(error);
        if (limit === undefined || limit >= end - next + 1n) throw error;
        this.logRanges.set(chainId, limit);
        console.log(
          `Chain ${chainId} log scan reduced to ${limit} blocks per request`,
        );
        continue;
      }
      const blocks = new Map<bigint, Block<bigint, false, 'latest'>>();
      async function row(log: Log): Promise<ScopedLog> {
        if (
          !log.blockHash ||
          !log.transactionHash ||
          log.logIndex === null ||
          log.blockNumber === null ||
          !log.topics.length ||
          log.removed ||
          !addresses.some((a) => isAddressEqual(a, log.address))
        )
          throw new Error('Unscoped or unconfirmed origin receipt');
        let block = blocks.get(log.blockNumber);
        if (!block) {
          block = await client.getBlock({ blockNumber: log.blockNumber });
          blocks.set(log.blockNumber, block);
        }
        if (block.hash !== log.blockHash)
          throw new Error('Origin changed during index');
        return {
          ...blockPosition(chainId, block),
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          emitter: log.address,
          data: log.data,
          topics: log.topics as ScopedLog['topics'],
        };
      }
      const rows: ScopedLog[] = [];
      for (const log of logs) rows.push(await row(log));
      const endBlock = await client.getBlock({ blockNumber: end });
      if (end === tip.number && tip.hash !== endBlock.hash)
        throw new Error('Index tip changed');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const insert = this.db.prepare(
          'INSERT OR IGNORE INTO pooled_logs VALUES (?,?,?,?,?)',
        );
        for (const log of rows)
          insert.run(
            this.release,
            chainId,
            log.txHash,
            log.logIndex,
            stringify(log),
          );
        this.db
          .prepare(
            'INSERT INTO pooled_cursor VALUES (?,?,?,?) ON CONFLICT(release,chain) DO UPDATE SET block=excluded.block,hash=excluded.hash',
          )
          .run(this.release, chainId, end.toString(), endBlock.hash);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      next = end + 1n;
    }
    return tip;
  }
}
