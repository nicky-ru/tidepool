import { describe, test, expect } from 'vitest';
import { AccountingReference, formatUsdc, validatePolicy } from './index.js';
const at = (block: number, index = 0) => ({
  block: BigInt(block),
  index: BigInt(index),
});
const deposit = (block: number, amount: bigint, index = 0) => ({
  id: `${block}/${index}`,
  at: at(block, index),
  amount,
});
describe('reference reconciliation', () => {
  test('newer credit survives an older snapshot exactly once', () => {
    const a = new AccountingReference();
    a.snapshot(10n, at(90));
    a.incoming(deposit(105, 3n));
    a.snapshot(12n, at(100));
    a.incoming(deposit(105, 3n));
    a.incoming(deposit(99, 2n));
    expect(a.observed).toBe(15n);
    a.snapshot(0n, at(95));
    expect(a.observed).toBe(15n);
  });
  test('withdrawal snapshot preceding deposits and same-block ordering', () => {
    const a = new AccountingReference();
    a.snapshot(7n, at(100, 5));
    a.incoming(deposit(98, 5n));
    a.incoming(deposit(100, 4n, 4));
    a.incoming(deposit(100, 2n, 6));
    expect(a.observed).toBe(9n);
  });
  test.each([true, false])(
    'paired payout/withdrawal transfer ordering %s',
    (first) => {
      const from = new AccountingReference(),
        to = new AccountingReference();
      from.snapshot(20n, at(90));
      to.snapshot(4n, at(90));
      if (first) to.incoming(deposit(100, 10n), true);
      from.snapshot(10n, at(101));
      to.snapshot(14n, at(101));
      if (!first) to.incoming(deposit(100, 10n), true);
      expect([from.observed, to.observed, to.ready]).toEqual([10n, 14n, true]);
    },
  );
  test('overflow cannot be cleared by an insufficient watermark', () => {
    const a = new AccountingReference(1);
    a.incoming(deposit(105, 3n));
    a.incoming(deposit(110, 4n));
    a.snapshot(12n, at(100));
    expect(a.ready).toBe(false);
    expect(a.observed).toBe(15n);
    a.snapshot(19n, at(111));
    expect(a.ready).toBe(true);
    expect(a.observed).toBe(19n);
  });
  test('missing paired report waits for fresh snapshot; self-transfer is exact', () => {
    const a = new AccountingReference();
    a.snapshot(20n, at(90));
    a.incoming(deposit(100, 10n), true);
    expect(a.ready).toBe(false);
    a.snapshot(20n, at(120));
    expect(a.observed).toBe(20n);
    expect(a.ready).toBe(true);
  });
});
test('policy and exact display boundaries', () => {
  expect(formatUsdc(9_950_000n)).toBe('9.950000');
  expect(() => validatePolicy(4_999_999n, 10_000_000n)).toThrow();
  expect(() => validatePolicy(10_000_000n, 9_999_999n)).toThrow();
  expect(() => validatePolicy(10_000_000n, 20_000_000n)).not.toThrow();
});
test('older identity conflict cannot erase later uncertainty', () => {
  const a = new AccountingReference();
  a.incoming(deposit(150, 1n));
  a.incoming(deposit(200, 2n), true);
  a.incoming({ ...deposit(150, 3n), id: 'conflict' });
  a.snapshot(10n, at(175));
  expect(a.ready).toBe(false);
  a.snapshot(12n, at(201));
  expect(a.ready).toBe(true);
});
