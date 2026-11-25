import { expect, test } from 'vitest';
import f from './pooled-cutover.json';
import profile from '../../../docs/v0.2/local-profile.json';

test('opposing fills conserve each chain and preserve LP ownership across a stalled exit', () => {
  expect(f.profile).toBe(profile.release);
  expect([f.base, f.unichain]).toEqual(profile.pool.chainIds);
  const a = f.forward;
  const b = f.reverse;
  expect([a.sourceChainId, a.destinationChainId]).toEqual([f.base, f.unichain]);
  expect([b.sourceChainId, b.destinationChainId]).toEqual([f.unichain, f.base]);
  for (const fill of [a, b]) {
    expect(BigInt(fill.grossDebit)).toBe(
      BigInt(fill.netCredit) + BigInt(fill.operatorFee) + BigInt(fill.poolFee),
    );
  }
  const bootstrap = f.bootstrap;
  const base =
    BigInt(bootstrap.base) + BigInt(a.grossDebit) - BigInt(a.operatorFee);
  const unichain = BigInt(bootstrap.unichain) - BigInt(a.netCredit);
  const admission = f.admission;
  expect(base + unichain).toBe(BigInt(admission.preFlowNav));
  expect(BigInt(bootstrap.shares)).toBe(BigInt(admission.preFlowSupply));
  expect(
    (BigInt(admission.deposit) * BigInt(bootstrap.shares)) / (base + unichain),
  ).toBe(BigInt(admission.shares));

  const stalled = f.stalledAfterReverseSourcePaid;
  const standingSupply = BigInt(bootstrap.shares) + BigInt(admission.shares);
  expect(BigInt(stalled.outstandingShares)).toBe(standingSupply);
  expect(BigInt(stalled.lp2LockedShares)).toBe(BigInt(admission.shares));
  expect(stalled.exitClaimsAllocated).toBe(false);
  expect(BigInt(stalled.basePoolCash)).toBe(base);
  expect(stalled.basePayoutReserved).toBe(b.netCredit);
  expect(base - BigInt(b.netCredit)).toBe(BigInt(stalled.baseFree));
  const availableUnichain = unichain + BigInt(admission.deposit);
  expect(BigInt(stalled.unichainFree)).toBe(availableUnichain);
  expect(stalled.unichainProvisionalSource).toBe(b.grossDebit);
  expect(BigInt(stalled.unichainPoolCash)).toBe(
    availableUnichain + BigInt(b.grossDebit),
  );

  const exit = f.exitAfterRecovery;
  expect(BigInt(exit.baseDistributable)).toBe(base - BigInt(b.netCredit));
  expect(BigInt(exit.unichainDistributable)).toBe(
    BigInt(stalled.unichainPoolCash) - BigInt(b.operatorFee),
  );
  expect(exit.sharesBurned).toBe(stalled.lp2LockedShares);
  const closing = f.closingAfterAllClaimsPaid;
  for (const [cash, claim, paid, residual] of [
    [exit.baseDistributable, exit.baseClaim, closing.lp2Base, closing.poolBase],
    [
      exit.unichainDistributable,
      exit.unichainClaim,
      closing.lp2Unichain,
      closing.poolUnichain,
    ],
  ] as const) {
    expect((BigInt(cash) * BigInt(exit.sharesBurned)) / standingSupply).toBe(
      BigInt(claim),
    );
    expect(paid).toBe(claim);
    expect(BigInt(residual) + BigInt(paid)).toBe(BigInt(cash));
  }
  expect(closing.merchant1Unichain).toBe(a.netCredit);
  expect(closing.merchant2Base).toBe(b.netCredit);
  expect(closing.operatorBase).toBe(a.operatorFee);
  expect(closing.operatorUnichain).toBe(b.operatorFee);
  for (const suffix of ['Base', 'Unichain']) {
    const total = (balances: Record<string, string>) =>
      Object.entries(balances).reduce(
        (sum, [account, amount]) =>
          account.endsWith(suffix) ? sum + BigInt(amount) : sum,
        0n,
      );
    expect(total(closing)).toBe(total(f.opening));
  }
});
