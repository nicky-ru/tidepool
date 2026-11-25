// Local scenario inputs. All money and share-of-year arithmetic uses integers.
import assert from 'node:assert/strict';

const unit = 1_000_000n;
const hours = 36n;
const lot = 50n * unit;
const operatorFee = 30_000n;
const lpFee = 90_000n;
const payout = lot - operatorFee - lpFee;
const startingCash = 100n * unit;
const floor = 1n * unit;
const batch = 50n * unit;
const railCost = 50_000n;
const requiredAnnualBps = 500n;
const purchaseAmount = 10_000n; // 0.01 USDC paid report
const costPerPurchase = 1_000n;
const ordinaryReaction = 100n;
const callbackCostPerFill = 20_000n;
const failedAttempt = 8_000n;
const manualRecovery = 5_000n;
const overhead = 100_000n;

const forward = Array(20).fill(0);
const reverse = Array(16).fill(1);
const interleaved = reverse.flatMap(() => [0, 1]).concat(forward.slice(16));

// Take the smallest whole batch that restores the destination floor;
// pay the rail expense from source cash when the modeled transfer takes place.
function replay(label, directions) {
  const cash = [startingCash, startingCash];
  const grossBySource = [0n, 0n];
  const changeWithoutRail = [0n, 0n];
  const requiredCash = [floor, floor];
  let railPrincipal = 0n;
  let railCharges = 0n;
  for (const source of directions) {
    const dest = 1 - source;
    if (cash[dest] < floor + payout) {
      const gap = floor + payout - cash[dest];
      const principal = ((gap + batch - 1n) / batch) * batch;
      assert(cash[source] >= floor + principal + railCost);
      cash[source] -= principal + railCost;
      cash[dest] += principal;
      railPrincipal += principal;
      railCharges += railCost;
    }
    grossBySource[source] += lot;
    cash[source] += lot - operatorFee;
    cash[dest] -= payout;
    changeWithoutRail[source] += lot - operatorFee;
    changeWithoutRail[dest] -= payout;
    const needed = floor - changeWithoutRail[dest];
    if (needed > requiredCash[dest]) requiredCash[dest] = needed;
    assert(cash[dest] >= floor);
  }
  const fills = BigInt(directions.length);
  const averageCapital = 2n * startingCash; // fixed supplied principal for the entire window
  const lpOperatingMargin = fills * lpFee - railCharges;
  assert.equal(cash[0] + cash[1], averageCapital + lpOperatingMargin);
  const denominator = 10_000n * 365n * 24n;
  const capitalCost =
    (averageCapital * requiredAnnualBps * hours + denominator - 1n) /
    denominator;
  // Each modeled lot accumulates paid reports; charge the acceptance work even before any Sweep.
  const purchases = (fills * lot) / purchaseAmount;
  const costs = {
    facilitatorSponsorship: purchases * costPerPurchase,
    ordinaryReactions: purchases * ordinaryReaction,
    incrementalCallbacks: fills * callbackCostPerFill,
    failedAttempt,
    manualRecovery,
    overhead,
  };
  const operatorRevenue = fills * operatorFee;
  const uncoveredAcceptance =
    costs.facilitatorSponsorship + costs.ordinaryReactions;
  return {
    label,
    fills,
    purchases,
    forwardGross: grossBySource[0],
    reverseGross: grossBySource[1],
    preFeeNetShift: grossBySource[0] - grossBySource[1],
    minimumStartingBaseWithoutRail: requiredCash[0],
    minimumStartingUnichainWithoutRail: requiredCash[1],
    railPrincipal,
    railCharges,
    averageCapital,
    capitalCost,
    lpFeeIncome: fills * lpFee,
    lpOperatingMargin,
    lpEconomicMargin: lpOperatingMargin - capitalCost,
    operatorTreasuryRevenue: operatorRevenue,
    acceptanceRevenue: 0n,
    uncoveredAcceptance,
    costs,
    operatorMargin:
      operatorRevenue - Object.values(costs).reduce((a, b) => a + b, 0n),
    closingBase: cash[0],
    closingUnichain: cash[1],
  };
}

const cases = [
  replay('alternating', interleaved),
  replay('forward first', forward.concat(reverse)),
  replay('reverse first', reverse.concat(forward)),
  replay('persistent one way', forward),
];
for (const scenario of cases.slice(0, 3))
  assert.equal(scenario.preFeeNetShift, 200n * unit);
assert(cases[1].railPrincipal > cases[0].railPrincipal);
console.log(
  JSON.stringify(
    {
      evidence: 'illustrative local scenario',
      unit: 'atomicUSDC',
      windowHours: hours,
      lot,
      operatorFee,
      lpFee,
      startingCashPerChain: startingCash,
      floor,
      replenishmentBatch: batch,
      expensePerReplenishment: railCost,
      requiredAnnualBps,
      purchaseAmount,
      costPerPurchase,
      ordinaryReaction,
      callbackCostPerFill,
      assumptions:
        'Instant modeled replenishment. Zero withdrawal or contribution over the 36-hour window. Each 50 USDC lot accumulates 5,000 sponsored 0.01 USDC purchases. Gas, recovery and overhead are USDC-equivalent scenario inputs. No subscription or acceptance revenue.',
      cases,
    },
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  ),
);
