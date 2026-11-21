import { expect, test } from 'vitest';
import { selectSource, paymentOptions, hashMatch } from '@reactive402/shared';
import { fixture, fixtureNames, MockTreasuryAdapter } from './index.js';
test('six numeric chains, acceptance-independent ranking and repeated lots', () => {
  const s = fixture();
  expect(s.config.chains).toHaveLength(6);
  s.config.chains[4]!.acceptedForPayments = false;
  for (const id of [2, 10])
    s.balances.find((b) => b.chainId === id)!.merchant = {
      kind: 'known',
      value: 25_000_000n,
    };
  expect(selectSource(s.config, s.balances)).toBe(2);
  const b = s.balances.find((b) => b.chainId === 2)!;
  b.merchant = { kind: 'known', value: 15_000_000n };
  expect(selectSource(s.config, s.balances)).toBe(10);
  s.balances.find((b) => b.chainId === 10)!.merchant = {
    kind: 'known',
    value: 0n,
  };
  expect(selectSource(s.config, s.balances)).toBe(2);
  b.merchant = { kind: 'known', value: 5_000_000n };
  expect(selectSource(s.config, s.balances)).toBe(null);
  b.merchant = { kind: 'known', value: 25_000_000n };
  s.config.threshold = 20_000_000n;
  expect(selectSource(s.config, s.balances)).toBe(2);
  b.merchant = { kind: 'known', value: 15_000_000n };
  expect(selectSource(s.config, s.balances)).toBe(null);
});
test('every preferred/source pair uses generic eligibility', () => {
  for (const dst of fixture().config.chains)
    for (const src of fixture().config.chains) {
      if (dst.chainId === src.chainId) continue;
      const s = fixture();
      s.config.preferredChainId = dst.chainId;
      s.balances.forEach(
        (b) =>
          (b.merchant = {
            kind: 'known',
            value: b.chainId === src.chainId ? 10_000_000n : 0n,
          }),
      );
      expect(selectSource(s.config, s.balances)).toBe(src.chainId);
    }
});
test('depletion, suppression, pause and option freshness', () => {
  const s = fixture('threshold');
  expect(selectSource(s.config, s.balances)).toBe(1301);
  expect(selectSource(s.config, s.balances, new Set([1301]))).toBe(null);
  s.config.paused = true;
  expect(selectSource(s.config, s.balances)).toBe(null);
  expect(paymentOptions(s.config, 1000)).toHaveLength(6);
  expect(() => paymentOptions(s.config, 31001)).toThrow();
  expect(
    selectSource(fixture('depleted').config, fixture('depleted').balances),
  ).toBe(null);
});
test('fixtures and adapter share one typed state vocabulary', async () => {
  for (const name of fixtureNames) {
    const a = new MockTreasuryAdapter(fixture(name));
    expect((await a.read()).mode).toBe('simulation');
  }
  const s = fixture('committed');
  const a = new MockTreasuryAdapter(s);
  await expect(a.submit({ kind: 'expire' }, s.config.merchant)).rejects.toThrow(
    'Commit',
  );
  expect(hashMatch(s.current!.terms)).toBe(s.current!.id);
  expect(hashMatch({ ...s.current!.terms, nonce: 2n })).not.toBe(s.current!.id);
});
test('nonfinite freshness and invalid route identities fail closed', () => {
  const s = fixture();
  expect(() => paymentOptions(s.config, NaN)).toThrow();
  s.config.fetchedAt = NaN;
  expect(() => paymentOptions(s.config, 1000)).toThrow();
  s.config.fetchedAt = 1000;
  s.config.chains[0]!.merchantVault =
    '0x0000000000000000000000000000000000000000';
  expect(() => paymentOptions(s.config, 1000)).toThrow();
});
test('incomplete onboarding does not disable ready payment routes', () => {
  const s = fixture();
  s.config.chains[1]!.readiness = 'SUBSCRIBING';
  s.config.chains[1]!.merchantVault =
    '0x0000000000000000000000000000000000000000';
  expect(paymentOptions(s.config, 1000)).toHaveLength(5);
});
test('mock rejects early expiry and wrong-chain claims; pays fixed entitlement once', async () => {
  const p = fixture('preparing'),
    a = new MockTreasuryAdapter(p);
  await expect(a.submit({ kind: 'expire' }, p.config.merchant)).rejects.toThrow(
    'deadline',
  );
  const s = fixture('claimable'),
    b = new MockTreasuryAdapter(s);
  await expect(
    b.submit(
      { kind: 'claim', chainId: 10, matchId: s.current!.id },
      s.config.merchant,
    ),
  ).rejects.toThrow('chain');
  await b.submit(
    { kind: 'claim', chainId: 84532, matchId: s.current!.id },
    s.config.merchant,
  );
  expect(s.current).toBe(null);
  expect(s.balances[0]!.merchant).toEqual({ kind: 'known', value: 9_950_000n });
  expect(s.balances[0]!.makerReserved).toBe(0n);
});
