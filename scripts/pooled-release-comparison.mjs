// Deterministic economics scenario. It makes no chain or quote requests.
import assert from 'node:assert/strict';

const unit = 1_000_000n;
const lot = 50n * unit;
const operatorFee = 30_000n;
const lpFee = 90_000n;
const payout = lot - operatorFee - lpFee;
const startingPerChain = 120n * unit;
const totalCapital = 2n * startingPerChain;
const pooledFloor = unit;
const windowMinutes = 360;
const minutesPerYear = 365n * 24n * 60n;
const hurdleBps = 500n;
const ticket = 10_000n;
const charge = {
  acceptedPurchase: 1_000n,
  ordinaryObservation: 100n,
  prepare: 6_000n,
  complete: 14_000n,
  failedAttempt: 8_000n,
  manualRecovery: 5_000n,
  exitPerChain: 4_000n,
  railPerBatch: 50_000n,
  overhead: 100_000n,
};
const railMinutes = 45;
const normalFillMinutes = 5;
const stalledFillMinutes = 180;
const failedDeliveryAfterMinutes = 10;
const exitMinutes = 10;
const chains = ['Base', 'Unichain'];
const actors = ['merchant-a-and-lp-a', 'merchant-b'];
const lpIds = [actors[0], 'independent-lp-b'];
const sum = (amounts) => amounts.reduce((total, amount) => total + amount, 0n);
const same = (amount) => [amount, amount];

function request(id, at, merchant, source, options = {}) {
  return {
    id,
    at,
    merchant,
    source,
    destination: 1 - source,
    deadline: at + 65,
    allowLocal: false,
    outcome: 'normal',
    ...options,
  };
}

const scenarios = [
  {
    name: 'zero fills',
    purchasesBelowThreshold: 500,
    demand: [request('Z1', 10, 0, 0, { outcome: 'cancel-before-commit' })],
  },
  {
    name: 'opposing demand',
    demand: [
      request('O1', 10, 0, 0),
      request('O2', 20, 1, 1),
      request('O3', 30, 0, 0),
      request('O4', 40, 1, 1),
      request('O5', 50, 0, 0),
      request('O6', 60, 1, 1),
    ],
  },
  {
    name: 'asymmetric burst',
    demand: [
      request('A1', 10, 0, 0),
      request('A2', 20, 0, 0),
      request('A3', 30, 0, 0),
      request('A4', 35, 1, 0, { allowLocal: true }),
      request('A5', 40, 0, 0),
      request('A6', 50, 0, 0),
      request('A7', 60, 0, 0),
      request('A8', 70, 1, 0, { allowLocal: true }),
      request('A9', 90, 1, 1),
      request('A10', 95, 1, 1),
    ],
  },
  {
    name: 'prolonged reservation and coincident exits',
    exitAt: 55,
    demand: [
      request('L1', 10, 0, 0, { outcome: 'stalled-after-commit' }),
      request('L2', 25, 1, 1),
      request('L3', 60, 1, 0, { allowLocal: true }),
      request('L4', 185, 0, 0),
      request('L5', 188, 1, 1),
      request('L6', 205, 0, 0),
    ],
  },
];

const designs = [
  { name: 'standing maker', pooled: false, steering: false },
  { name: 'pooled', pooled: true, steering: false },
  { name: 'pooled with steering', pooled: true, steering: true },
];

function replay(scenario, design) {
  // Standing quotes have dedicated bilateral books; the pooled books are shared.
  const inventory = design.pooled
    ? [same(startingPerChain)]
    : [same(startingPerChain / 2n), same(startingPerChain / 2n)];
  const book = (merchant) => inventory[design.pooled ? 0 : merchant];
  const floor = design.pooled ? pooledFloor : pooledFloor / 2n;
  const merchants = actors.map((id) => ({
    id,
    wallets: same(0n),
    receipts: 0n,
    treasuryFees: 0n,
  }));
  const demand = scenario.demand.map((order) => ({
    ...order,
    status: 'future',
  }));
  const costs = {
    facilitatorSponsorship: 0n,
    ordinaryObservations: 0n,
    treasuryPrepares: 0n,
    treasuryCompletions: 0n,
    unsuccessfulAttempts: 0n,
    manualRecovery: 0n,
    exitDelivery: 0n,
    overhead: charge.overhead,
  };
  const events = [];
  const exits = [];
  let active;
  let exitWaiting = false;
  let receipts = 0n;
  let merchantFees = 0n;
  let operatorRevenue = 0n;
  let railPrincipal = 0n;
  let railCost = 0n;
  let railCash = 0n;
  let returnedPrincipal = 0n;
  let capitalMinutes = 0n;
  let peakCapital = 0n;
  let reservedDestinationMinutes = 0n;
  let peakReservedDestination = 0n;

  function accept(merchant, source, amount) {
    assert.equal(amount % ticket, 0n);
    merchants[merchant].wallets[source] += amount;
    merchants[merchant].receipts += amount;
    receipts += amount;
    const purchases = amount / ticket;
    costs.facilitatorSponsorship += purchases * charge.acceptedPurchase;
    costs.ordinaryObservations += purchases * charge.ordinaryObservation;
  }

  function finishFill(order, at) {
    if (order.outcome === 'cancel-before-commit') {
      costs.unsuccessfulAttempts += charge.failedAttempt;
      order.status = 'cancelled';
      events.push({ at, type: 'cancel-before-commit', id: order.id });
      return;
    }
    assert.equal(order.status, 'committed');
    const merchant = merchants[order.merchant];
    assert(merchant.wallets[order.source] >= lot);
    const cash = book(order.merchant);
    assert(cash[order.destination] >= payout);
    cash[order.source] += lot - operatorFee;
    cash[order.destination] -= payout;
    merchant.wallets[order.source] -= lot;
    merchant.wallets[order.destination] += payout;
    merchant.treasuryFees += lot - payout;
    merchantFees += lot - payout;
    operatorRevenue += operatorFee;
    costs.treasuryCompletions += charge.complete;
    if (order.outcome === 'stalled-after-commit')
      costs.manualRecovery += charge.manualRecovery;
    order.status = 'filled';
    order.usableAt = at;
    order.proceeds = payout;
    events.push({ at, type: 'payout-usable', id: order.id });
  }

  function priceExits(at) {
    // Each equal provider redeems half of its original position at a common snapshot.
    const claims = lpIds.map((lp, index) => ({
      lp,
      amounts: inventory[design.pooled ? 0 : index].map(
        (cash) => cash / (design.pooled ? 4n : 2n),
      ),
      principal: totalCapital / 4n,
      requestedAt: scenario.exitAt,
      pricedAt: at,
      payableAt: at + exitMinutes,
    }));
    for (const [index, claim] of claims.entries()) {
      const cash = inventory[design.pooled ? 0 : index];
      claim.amounts.forEach((amount, chain) => {
        cash[chain] -= amount;
      });
      exits.push(claim);
    }
    exitWaiting = false;
    events.push({ at, type: 'exit-epoch-priced' });
  }

  function schedule(at) {
    const pending = demand.filter((order) => order.status === 'queued');
    const oldestFunded = pending.find(
      (order) => book(order.merchant)[order.destination] >= floor + payout,
    );
    if (oldestFunded) {
      const order = oldestFunded;
      const duration =
        order.outcome === 'stalled-after-commit'
          ? stalledFillMinutes
          : normalFillMinutes;
      order.reservedAt = at;
      order.status = 'prepared';
      costs.treasuryPrepares += charge.prepare;
      active = { type: 'fill', order, done: at + duration };
      events.push({ at, type: 'reserve', id: order.id });
      if (order.outcome !== 'cancel-before-commit') {
        order.status = 'committed';
        order.committedAt = at;
        events.push({ at, type: 'commit', id: order.id });
      }
      return;
    }

    const needsRail = pending.find(
      (order) =>
        at + railMinutes + normalFillMinutes <= order.deadline &&
        book(order.merchant)[order.source] >= floor + lot + charge.railPerBatch,
    );
    if (needsRail) {
      const cash = book(needsRail.merchant);
      cash[needsRail.source] -= lot + charge.railPerBatch;
      railPrincipal += lot;
      railCost += charge.railPerBatch;
      railCash += lot;
      active = { type: 'rail', order: needsRail, done: at + railMinutes };
      events.push({ at, type: 'rail-departure', id: needsRail.id });
    }
  }

  if (scenario.purchasesBelowThreshold)
    accept(0, 1, BigInt(scenario.purchasesBelowThreshold) * ticket);

  for (let at = 0; at <= windowMinutes; at++) {
    if (
      active?.type === 'fill' &&
      active.order.outcome === 'stalled-after-commit' &&
      at === active.order.committedAt + failedDeliveryAfterMinutes
    ) {
      costs.unsuccessfulAttempts += charge.failedAttempt;
      events.push({ at, type: 'failed-commit-delivery', id: active.order.id });
    }
    if (active?.done === at) {
      if (active.type === 'fill') finishFill(active.order, at);
      else {
        book(active.order.merchant)[active.order.destination] += lot;
        railCash -= lot;
        events.push({ at, type: 'rail-arrival', id: active.order.id });
      }
      active = undefined;
    }
    for (const claim of exits) {
      if (claim.payableAt !== at) continue;
      claim.paidAt = at;
      returnedPrincipal += claim.principal;
      costs.exitDelivery +=
        BigInt(claim.amounts.filter((amount) => amount > 0n).length) *
        charge.exitPerChain;
      events.push({ at, type: 'exit-claims-paid', lp: claim.lp });
    }
    if (scenario.exitAt === at) {
      exitWaiting = true;
      events.push({ at, type: 'two-exits-requested' });
    }
    for (const order of demand) {
      if (order.at === at) {
        accept(order.merchant, order.source, lot);
        if (design.steering && order.allowLocal) {
          order.status = 'retained-locally';
          order.usableAt = at;
          order.proceeds = lot;
        } else order.status = 'queued';
      }
      if (
        order.status === 'queued' &&
        order.deadline < at + normalFillMinutes
      ) {
        order.status = 'expired';
        order.missedAt = at;
      }
    }
    if (!active && exitWaiting) priceExits(at);
    if (!active && at < windowMinutes) schedule(at);

    const capital = totalCapital - returnedPrincipal;
    const reserved = active?.type === 'fill' ? payout : 0n;
    if (active?.type === 'fill') {
      const { merchant, source, destination } = active.order;
      assert(merchants[merchant].wallets[source] >= lot);
      assert(book(merchant)[destination] - reserved >= floor);
    }
    if (at < windowMinutes) {
      capitalMinutes += capital;
      reservedDestinationMinutes += reserved;
    }
    if (capital > peakCapital) peakCapital = capital;
    if (reserved > peakReservedDestination) peakReservedDestination = reserved;

    const assets =
      sum(inventory.flat()) +
      railCash +
      sum(exits.flatMap((claim) => claim.amounts));
    assert.equal(
      totalCapital + receipts,
      assets +
        sum(merchants.flatMap((merchant) => merchant.wallets)) +
        operatorRevenue +
        railCost,
    );
    assert(inventory.flat().every((amount) => amount >= 0n));
    assert(
      merchants.every((merchant) =>
        merchant.wallets.every((amount) => amount >= 0n),
      ),
    );
  }

  const filled = demand.filter((order) => order.status === 'filled');
  const onTime = (order) => order.usableAt <= order.deadline;
  const retained = demand.filter(
    (order) => order.status === 'retained-locally',
  );
  const crossChainWait = filled.map((order) => order.usableAt - order.at);
  const exitsPaid = exits.filter((claim) => claim.paidAt !== undefined);
  const remainingAssets = sum(inventory.flat()) + railCash;
  const paid = sum(exitsPaid.flatMap((claim) => claim.amounts));
  const exitPayable = sum(
    exits
      .filter((claim) => claim.paidAt === undefined)
      .flatMap((claim) => claim.amounts),
  );
  const netReturn = remainingAssets + paid + exitPayable - totalCapital;
  const hurdleDenominator = 10_000n * minutesPerYear;
  const capitalCharge =
    (capitalMinutes * hurdleBps + hurdleDenominator - 1n) / hurdleDenominator;
  const averageCapital = capitalMinutes / BigInt(windowMinutes);
  const averageWait = crossChainWait.length
    ? crossChainWait.reduce((total, wait) => total + wait, 0) /
      crossChainWait.length
    : null;
  assert.equal(netReturn, BigInt(filled.length) * lpFee - railCost);
  assert.equal(merchantFees, netReturn + railCost + operatorRevenue);
  return {
    design: design.name,
    fills: {
      requested: demand.length,
      crossChain: filled.length,
      onTimeCrossChain: filled.filter(onTime).length,
      authorizedLocalRetentions: retained.length,
      onTimeIncludingAuthorizedLocal: [...filled, ...retained].filter(onTime)
        .length,
      crossChainRateBps: Math.floor((filled.length * 10_000) / demand.length),
      expired: demand.filter((order) => order.status === 'expired').length,
      cancelled: demand.filter((order) => order.status === 'cancelled').length,
    },
    timeToUsableMinutes: {
      totalCrossChain: crossChainWait.reduce((total, wait) => total + wait, 0),
      averageCrossChain: averageWait,
      maxCrossChain: crossChainWait.length ? Math.max(...crossChainWait) : null,
      crossChainSample: crossChainWait.length,
      authorizedLocal: retained.length ? 0 : null,
    },
    external: { railPrincipal, railCost, railCashInTransit: railCash },
    capital: {
      starting: totalCapital,
      peak: peakCapital,
      average: averageCapital,
      capitalMinutes,
      peakReservedDestination,
      reservedDestinationMinutes,
      returnedPrincipal,
    },
    merchants: {
      receipts,
      treasuryFees: merchantFees,
      acceptanceFees: 0n,
      totalFees: merchantFees,
      byMerchant: merchants,
    },
    liquidityProviders: {
      feeIncome: BigInt(filled.length) * lpFee,
      railCosts: railCost,
      remainingAssets,
      paid,
      exitPayable,
      netReturn,
      periodReturnOnAverageCapitalBps:
        (netReturn * 10_000n * BigInt(windowMinutes)) / capitalMinutes,
      capitalCharge,
      returnAfterCapitalCharge: netReturn - capitalCharge,
    },
    operator: {
      treasuryRevenue: operatorRevenue,
      acceptanceRevenue: 0n,
      subscriptionRevenue: 0n,
      acceptanceSubsidy:
        costs.facilitatorSponsorship + costs.ordinaryObservations,
      costs,
      totalCost: sum(Object.values(costs)),
      margin: operatorRevenue - sum(Object.values(costs)),
    },
    demand,
    exits,
    events,
  };
}

const results = scenarios.map((scenario) => ({
  ...scenario,
  designs: designs.map((design) => replay(scenario, design)),
}));

for (const comparison of results) {
  const baseline = comparison.designs[0];
  for (const design of comparison.designs) {
    assert.equal(design.merchants.receipts, baseline.merchants.receipts);
    assert.equal(design.capital.starting, baseline.capital.starting);
    assert.deepEqual(
      design.demand.map(
        ({
          id,
          at,
          merchant,
          source,
          destination,
          deadline,
          allowLocal,
          outcome,
        }) => ({
          id,
          at,
          merchant,
          source,
          destination,
          deadline,
          allowLocal,
          outcome,
        }),
      ),
      comparison.demand,
    );
    assert(
      design.demand.every(
        (order) => order.status !== 'retained-locally' || order.allowLocal,
      ),
    );
    assert(
      design.demand.every(
        (order) => order.committedAt === undefined || order.status === 'filled',
      ),
    );
  }
}
const [zero, opposing, asymmetric, lock] = results;
assert(
  zero.designs.every(
    (design) =>
      design.fills.crossChain === 0 &&
      design.fills.cancelled === 1 &&
      design.operator.costs.unsuccessfulAttempts > 0n &&
      design.operator.acceptanceSubsidy > 0n,
  ),
);
assert(
  opposing.designs[1].external.railPrincipal <
    opposing.designs[0].external.railPrincipal,
);
assert.equal(asymmetric.designs[2].fills.authorizedLocalRetentions, 2);
assert(
  asymmetric.designs[2].external.railPrincipal <
    asymmetric.designs[1].external.railPrincipal,
);
for (const design of lock.designs) {
  assert.equal(design.demand[0].status, 'filled');
  assert(design.demand[0].usableAt > design.demand[0].deadline);
  assert(design.operator.costs.unsuccessfulAttempts > 0n);
  assert(design.operator.costs.manualRecovery > 0n);
  assert.equal(design.exits.length, 2);
  for (const claim of design.exits) {
    assert.equal(claim.pricedAt, design.demand[0].usableAt);
    assert.equal(claim.paidAt - claim.requestedAt, 145);
  }
}

console.log(
  JSON.stringify(
    {
      evidence:
        'synthetic deterministic replay; no market or chain observations',
      unit: 'atomicUSDC',
      windowMinutes,
      chains,
      actors,
      lpIds,
      lot,
      payout,
      operatorFee,
      lpFee,
      startingPerChain,
      pooledFloor,
      hurdleBps,
      ticket,
      normalFillMinutes,
      stalledFillMinutes,
      failedDeliveryAfterMinutes,
      railMinutes,
      exitMinutes,
      charge,
      results,
    },
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  ),
);
