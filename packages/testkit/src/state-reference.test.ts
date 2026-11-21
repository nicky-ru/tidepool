import { expect, test } from 'vitest';
import { DecisionReference, LegReference } from './state-reference.js';
test('late acknowledgement can never both cancel and commit', () => {
  for (const now of [299, 300, 301]) {
    const c = new DecisionReference(300);
    c.ack(0, true, 1);
    c.ack(1, true, now);
    expect(c.decision).toBe(now < 300 ? 'COMMIT' : 'CANCEL');
    c.ack(1, true, 1);
    expect(c.decision).toBe(now < 300 ? 'COMMIT' : 'CANCEL');
  }
});
test('unknown cancellation tombstone prevents delayed prepare', () => {
  const l = new LegReference();
  l.decide('CANCEL');
  l.prepare(10n);
  expect(l.reserved).toBe(0n);
  expect(l.state).toBe('CANCELLED');
  expect(() => l.decide('COMMIT')).toThrow();
});
test('partial commit and transfer failure never allow refunds or double pay', () => {
  const c = new DecisionReference(300),
    a = new LegReference(),
    b = new LegReference();
  a.prepare(10n);
  b.prepare(9n);
  c.ack(0, true, 1);
  c.ack(1, true, 2);
  a.decide('COMMIT');
  expect(() => c.expire(500)).toThrow();
  expect(b.reserved).toBe(9n);
  b.decide('COMMIT', false);
  expect(b.reserved).toBe(9n);
  expect(() => b.decide('CANCEL')).toThrow();
  b.decide('COMMIT');
  for (let i = 0; i < 20; i++) {
    a.decide('COMMIT');
    b.decide('COMMIT');
  }
  expect([a.paid, b.paid, a.reserved, b.reserved]).toEqual([10n, 9n, 0n, 0n]);
});
