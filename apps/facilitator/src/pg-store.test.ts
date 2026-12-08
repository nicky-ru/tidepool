import { beforeEach, expect, test, vi } from 'vitest';
import type { Envelope } from './store.js';
import { testSponsor } from './testing.js';

interface MockState {
  nonces: Map<string, number>;
  transactions: Map<
    string,
    { envelope: string; raw: string | null; hash: string | null }
  >;
  revisions: Map<string, { revision: string; digest: string }>;
  queries: string[];
  connectCalls: number;
  lock: Promise<void>;
}

const state: MockState = {
  nonces: new Map(),
  transactions: new Map(),
  revisions: new Map(),
  queries: [],
  connectCalls: 0,
  lock: Promise.resolve(),
};

function runQuery(
  sql: string,
  params: unknown[] = [],
): { rows: Record<string, unknown>[] } {
  const normalized = sql.replace(/\s+/g, ' ').trim();
  state.queries.push(normalized);

  if (normalized.startsWith('CREATE TABLE IF NOT EXISTS')) {
    return { rows: [] };
  }
  if (
    normalized === 'BEGIN' ||
    normalized === 'COMMIT' ||
    normalized === 'ROLLBACK'
  ) {
    return { rows: [] };
  }
  if (
    normalized.startsWith(
      'SELECT t.envelope, t.raw, t.hash, p.result FROM transactions t',
    )
  ) {
    const tx = state.transactions.get(String(params[0]));
    return {
      rows: tx ? [{ ...tx, result: null }] : [],
    };
  }
  if (
    normalized.startsWith('INSERT INTO nonces (sponsor, chain_id, next_nonce)')
  ) {
    const key = `${String(params[0])}:${String(params[1])}`;
    if (normalized.includes('ON CONFLICT DO NOTHING')) {
      if (!state.nonces.has(key)) state.nonces.set(key, 0);
      return { rows: [] };
    }
    state.nonces.set(key, Number(params[2]));
    return { rows: [] };
  }
  if (
    normalized.startsWith(
      'SELECT next_nonce::text AS next_nonce FROM nonces WHERE sponsor = $1 AND chain_id = $2 FOR UPDATE',
    )
  ) {
    const key = `${String(params[0])}:${String(params[1])}`;
    const next = state.nonces.get(key);
    return {
      rows: next !== undefined ? [{ next_nonce: String(next) }] : [],
    };
  }
  if (normalized.startsWith('INSERT INTO transactions (id, envelope)')) {
    state.transactions.set(String(params[0]), {
      envelope: String(params[1]),
      raw: null,
      hash: null,
    });
    return { rows: [] };
  }
  if (
    normalized.startsWith(
      'SELECT digest FROM acceptance_revisions WHERE scope = $1 AND revision = $2',
    )
  ) {
    const entry = state.revisions.get(String(params[0]));
    return {
      rows:
        entry && entry.revision === String(params[1])
          ? [{ digest: entry.digest }]
          : [],
    };
  }
  if (
    normalized.startsWith(
      'SELECT revision::text AS revision, digest FROM acceptance_revisions WHERE scope = $1 FOR UPDATE',
    )
  ) {
    const entry = state.revisions.get(String(params[0]));
    return { rows: entry ? [entry] : [] };
  }
  if (normalized.startsWith('INSERT INTO acceptance_revisions')) {
    state.revisions.set(String(params[0]), {
      revision: String(params[1]),
      digest: String(params[2]),
    });
    return { rows: [] };
  }
  throw new Error(`Unexpected SQL in mock Pool: ${normalized}`);
}

vi.mock('@neondatabase/serverless', () => {
  class MockPool {
    async query(sql: string, params?: unknown[]) {
      return runQuery(sql, params);
    }

    async connect() {
      state.connectCalls += 1;
      let releaseRowLock: (() => void) | undefined;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized === 'BEGIN') {
            const prev = state.lock;
            let resolveNext!: () => void;
            state.lock = new Promise<void>((resolve) => {
              resolveNext = resolve;
            });
            await prev;
            releaseRowLock = resolveNext;
          }
          try {
            return runQuery(sql, params);
          } finally {
            if (normalized === 'COMMIT' || normalized === 'ROLLBACK') {
              releaseRowLock?.();
              releaseRowLock = undefined;
            }
          }
        },
        release: () => {
          releaseRowLock?.();
          releaseRowLock = undefined;
        },
      };
    }
  }
  return { Pool: MockPool };
});

const { PostgresCoordinationStore } = await import('./pg-store.js');

const envelope: Omit<Envelope, 'nonce'> = {
  chainId: 84532,
  to: testSponsor.address,
  data: '0x1234',
  gas: '100000',
  maxFeePerGas: '2',
  maxPriorityFeePerGas: '1',
};

beforeEach(() => {
  state.nonces.clear();
  state.transactions.clear();
  state.revisions.clear();
  state.queries = [];
  state.connectCalls = 0;
  state.lock = Promise.resolve();
});

test('cold-start reserve seeds nonce row before FOR UPDATE and serializes concurrent reservations', async () => {
  const store = new PostgresCoordinationStore('postgres://mock/test');
  const [first, second] = await Promise.all([
    store.reserve('pay-1', testSponsor.address, 84532, 0, envelope),
    store.reserve('pay-2', testSponsor.address, 84532, 0, envelope),
  ]);

  expect([first.envelope.nonce, second.envelope.nonce].sort()).toEqual([0, 1]);

  const seedIdx = state.queries.findIndex((q) =>
    q.includes(
      'INSERT INTO nonces (sponsor, chain_id, next_nonce) VALUES ($1, $2, 0) ON CONFLICT DO NOTHING',
    ),
  );
  const lockIdx = state.queries.findIndex((q) =>
    q.includes(
      'SELECT next_nonce::text AS next_nonce FROM nonces WHERE sponsor = $1 AND chain_id = $2 FOR UPDATE',
    ),
  );
  expect(seedIdx).toBeGreaterThan(-1);
  expect(lockIdx).toBeGreaterThan(seedIdx);

  const replayed = await store.reserve(
    'pay-1',
    testSponsor.address,
    84532,
    99,
    envelope,
  );
  expect(replayed.envelope.nonce).toBe(first.envelope.nonce);
});

test('recordRevision skips transaction and FOR UPDATE when (revision, digest) already matches', async () => {
  const store = new PostgresCoordinationStore('postgres://mock/test');
  await store.recordRevision('scope-a', '2', 'digest-2');
  expect(state.connectCalls).toBe(1);

  state.queries = [];
  state.connectCalls = 0;

  await store.recordRevision('scope-a', '2', 'digest-2');
  expect(state.connectCalls).toBe(0);
  expect(state.queries).toEqual([
    'SELECT digest FROM acceptance_revisions WHERE scope = $1 AND revision = $2',
  ]);

  await expect(
    store.recordRevision('scope-a', '2', 'digest-other'),
  ).rejects.toThrow('Merchant endpoint revision replay or conflict');
  expect(state.connectCalls).toBe(1);

  await expect(
    store.recordRevision('scope-a', '1', 'digest-1'),
  ).rejects.toThrow('Merchant endpoint revision replay or conflict');
  expect(state.connectCalls).toBe(2);

  await store.recordRevision('scope-a', '3', 'digest-3');
  expect(state.connectCalls).toBe(3);
  expect(state.revisions.get('scope-a')).toEqual({
    revision: '3',
    digest: 'digest-3',
  });
});
