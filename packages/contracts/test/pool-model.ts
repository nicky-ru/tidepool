import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PoolModel, opposite } from '../test-support/pool-model.js';
import type { Side } from '../test-support/pool-model.js';
import fixture from '../../testkit/src/pooled-cutover.json' with { type: 'json' };

function scenario(reverse: boolean) {
  let m = new PoolModel();
  function twice(fn: () => void) {
    fn();
    fn();
  }
  function deposit(id: string, side: Side, maker: string, str: string) {
    const n = BigInt(str);
    twice(() => m.move(id + 'queue', side, maker, 'queued/' + maker, n, maker));
    twice(() => m.admit(id, side, maker, n));
  }
  for (const s of ['base', 'uni'] as const) m.seed(s, 'lp1', 100000000n);
  m.seed('uni', 'lp2', 100045000n);
  m.seed('base', 'm1', 50000000n);
  m.seed('uni', 'm2', 25000000n);
  deposit('a', 'base', 'lp1', fixture.bootstrap.base);
  deposit('b', 'uni', 'lp1', fixture.bootstrap.unichain);
  function fill(side: Side, merchant: string, terms: typeof fixture.forward) {
    const { grossDebit, netCredit, operatorFee, poolFee } = terms;
    m.open(
      merchant,
      merchant,
      side,
      BigInt(grossDebit),
      BigInt(netCredit),
      BigInt(operatorFee),
      BigInt(poolFee),
    );
    const order = reverse ? [opposite(side), side] : [side, opposite(side)];
    for (const s of order) twice(() => m.prepare(s));
    assert.throws(() => m.move('withdraw', side, merchant, 'owner', 1n));
    assert.throws(() => m.open('contender', 'other', side, 1n, 1n, 0n, 0n));
    twice(() => m.decide(true));
    assert.throws(() => m.decide(false));
    if (merchant === 'm2') {
      twice(() => m.settle(side));
      m.lock('lp2', 100000000n);
      assert.throws(() => m.exit('exit', 'lp2'));
      assert.equal(
        m.balance('base', 'free'),
        BigInt(fixture.stalledAfterReverseSourcePaid.baseFree),
      );
      assert.equal(m.balance('uni', 'provisional'), 25000000n);
    }
    if (reverse) m = PoolModel.resume(m.checkpoint());
    for (const s of order) twice(() => m.settle(s));
    twice(() => m.complete(merchant));
    twice(() =>
      m.move(
        merchant + 'collect',
        side,
        'operatorPayable',
        'operator',
        BigInt(operatorFee),
        'operator',
      ),
    );
  }
  fill('base', 'm1', fixture.forward);
  deposit('c', 'uni', 'lp2', fixture.admission.deposit);
  assert.equal(m.state.shares.get('lp2'), BigInt(fixture.admission.shares));
  fill('uni', 'm2', fixture.reverse);
  twice(() => m.exit('exit', 'lp2'));
  for (const s of ['base', 'uni'] as const)
    twice(() =>
      m.move(
        s + 'pay',
        s,
        'claim/lp2',
        'lp2',
        m.balance(s, 'claim/lp2') || m.balance(s, 'lp2'),
      ),
    );
  const closing = fixture.closingAfterAllClaimsPaid;
  for (const [s, account, expected] of [
    ['base', 'free', closing.poolBase],
    ['uni', 'free', closing.poolUnichain],
    ['uni', 'm1', closing.merchant1Unichain],
    ['base', 'm2', closing.merchant2Base],
    ['base', 'operator', closing.operatorBase],
    ['uni', 'operator', closing.operatorUnichain],
    ['base', 'lp2', closing.lp2Base],
    ['uni', 'lp2', closing.lp2Unichain],
  ] as const)
    assert.equal(m.balance(s, account), BigInt(expected));
  for (const [s, opening] of [
    ['base', 150000000n],
    ['uni', 225045000n],
  ] as const)
    assert.equal(
      [...m.state.cash]
        .filter(([key]) => key.startsWith(s + '/'))
        .reduce((a, [, b]) => a + b, 0n),
      opening,
    );
  return [...m.state.cash].sort();
}
void test('journal reconciles the two-router golden scenario through replay and restart', () =>
  assert.deepEqual(scenario(true), scenario(false)));
void test('one-way exhaustion, quarantine, reverse fill and impaired bounded replenishment', () => {
  const m = new PoolModel();
  m.seed('uni', 'free', 20n);
  m.seed('base', 'buyer', 30n);
  m.seed('uni', 'rail', 20n);
  m.seed('uni', 'quarantined', 100n);
  for (const id of ['1', '2']) {
    m.open(id, 'buyer', 'base', 10n, 10n, 0n, 0n);
    m.prepare('base');
    m.prepare('uni');
    m.decide(true);
    m.settle('uni');
    m.settle('base');
    m.complete(id);
  }
  m.open('3', 'buyer', 'base', 10n, 10n, 0n, 0n);
  m.prepare('base');
  assert.throws(() => m.prepare('uni'));
  m.decide(false);
  m.state.paused.add('uni');
  assert.throws(() => m.open('paused', 'buyer', 'uni', 1n, 1n, 0n, 0n));
  m.state.paused.clear();
  m.open('back', 'buyer', 'uni', 5n, 5n, 0n, 0n);
  m.prepare('uni');
  m.prepare('base');
  m.decide(true);
  m.settle('uni');
  m.settle('base');
  m.complete('back');
  assert.throws(() => m.arrive('rail1', 8n, 1n));
  m.sendRail('rail1', 'base', 10n, 2n);
  assert.equal(m.balance('base', 'free'), 5n);
  assert.throws(() => m.arrive('rail1', 8n, 1n, 'unapproved'));
  assert.throws(() => m.arrive('rail1', 5n, 3n));
  m.arrive('rail1', 8n, 1n);
  PoolModel.resume(m.checkpoint()).arrive('rail1', 8n, 1n);
  assert.equal(m.balance('uni', 'free'), 13n);
  assert.equal(m.balance('base', 'loss'), 1n);
  assert.equal(m.balance('base', 'expense'), 1n);
});

void test('zero reconciled NAV with outstanding shares leaves the pending deposit returnable', () => {
  const m = new PoolModel();
  m.seed('base', 'queued/a', 5n);
  m.admit('bootstrap', 'base', 'a', 5n);
  m.move('impairment', 'base', 'free', 'loss', 5n, 'approved-rail');
  m.seed('uni', 'queued/b', 2n);
  assert.throws(() => m.admit('after-loss', 'uni', 'b', 2n), /zero NAV/);
  assert.equal(m.supply(), 5n);
  assert.equal(m.balance('uni', 'queued/b'), 2n);
});
