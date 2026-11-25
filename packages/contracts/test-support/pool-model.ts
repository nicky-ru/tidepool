// A deterministic nominal-parity ledger. Each posting names the local receipt
// that authorized a movement. The two routers own separate cash accounts.
import { deserialize, serialize } from 'node:v8';

export type Side = 'base' | 'uni';
export type Posting = {
  id: string;
  chain: Side;
  from: string;
  to: string;
  value: bigint;
  actor: string;
  receipt: string;
  pool: string;
  token: string;
  deployment: string;
};
type Fill = {
  id: string;
  merchant: string;
  source: Side;
  gross: bigint;
  net: bigint;
  fee: bigint;
  gain: bigint;
  decision: 'none' | 'commit' | 'cancel';
  prepared: Set<Side>;
  paid: Set<Side>;
};
export function opposite(side: Side): Side {
  return side === 'base' ? 'uni' : 'base';
}
export class PoolModel {
  state = {
    cash: new Map<string, bigint>(),
    log: new Map<string, Posting>(),
    shares: new Map<string, bigint>(),
    locked: new Map<string, bigint>(),
    live: undefined as Fill | undefined,
    paused: new Set<Side>(),
    used: new Set<string>(),
    transit: undefined as
      | { id: string; source: Side; principal: bigint; maxCost: bigint }
      | undefined,
  };
  checkpoint() {
    return serialize(this.state);
  }
  static resume(saved: Buffer) {
    const next = new PoolModel();
    next.state = deserialize(saved) as typeof next.state;
    return next;
  }
  balance(chain: Side, account: string) {
    return this.state.cash.get(chain + '/' + account) ?? 0n;
  }
  seed(chain: Side, account: string, value: bigint) {
    this.state.cash.set(chain + '/' + account, value);
  }
  move(
    id: string,
    chain: Side,
    from: string,
    to: string,
    value: bigint,
    actor = 'router',
  ) {
    const old = this.state.log.get(id);
    if (old) {
      if (
        old.chain !== chain ||
        old.from !== from ||
        old.to !== to ||
        old.value !== value ||
        old.actor !== actor
      )
        throw Error('conflicting receipt');
      return;
    }
    if (value < 0n || this.balance(chain, from) < value)
      throw Error('insufficient free cash');
    this.seed(chain, from, this.balance(chain, from) - value);
    this.seed(chain, to, this.balance(chain, to) + value);
    this.state.log.set(id, {
      id,
      chain,
      from,
      to,
      value,
      actor,
      pool: 'pilot',
      token: chain + '/USDC',
      deployment: 'ledger-prototype',
      receipt: chain + '/' + actor + '/' + id,
    });
  }
  supply() {
    return [...this.state.shares.values()].reduce((a, b) => a + b, 0n);
  }
  admit(id: string, side: Side, maker: string, value: bigint, minimum = 1n) {
    if (this.state.used.has(id)) return;
    if (this.state.live || this.state.transit) throw Error('epoch pending');
    const nav = this.balance('base', 'free') + this.balance('uni', 'free');
    const supply = this.supply();
    if (supply !== 0n && nav === 0n) throw Error('zero NAV');
    const units = supply === 0n ? value : (value * supply) / nav;
    if (units < minimum || units === 0n) throw Error('minimum shares');
    this.move(id, side, 'queued/' + maker, 'free', value, 'register');
    this.state.shares.set(maker, (this.state.shares.get(maker) ?? 0n) + units);
    this.state.used.add(id);
  }
  open(
    id: string,
    merchant: string,
    source: Side,
    gross: bigint,
    net: bigint,
    fee: bigint,
    gain: bigint,
  ) {
    if (this.state.live || this.state.transit || this.state.used.has(id))
      throw Error('slot');
    if (this.state.paused.size || !net || gross !== net + fee + gain)
      throw Error('terms');
    this.state.used.add(id);
    this.state.live = {
      id,
      merchant,
      source,
      gross,
      net,
      fee,
      gain,
      decision: 'none',
      prepared: new Set(),
      paid: new Set(),
    };
  }
  prepare(side: Side, floor = 0n) {
    const m = this.state.live!;
    if (m.prepared.has(side)) return;
    if (m.decision !== 'none' || this.state.paused.has(side))
      throw Error('gate');
    const source = side === m.source,
      from = source ? m.merchant : 'free',
      value = source ? m.gross : m.net;
    if (this.balance(side, from) < floor + value) throw Error('floor');
    this.move(m.id + side + 'prepare', side, from, 'reserved', value);
    m.prepared.add(side);
  }
  decide(commit: boolean) {
    const m = this.state.live!,
      decision = commit ? 'commit' : 'cancel';
    if (m.decision !== 'none' && m.decision !== decision)
      throw Error('irrevocable');
    if (commit && m.prepared.size !== 2) throw Error('missing prepare');
    m.decision = decision;
    if (!commit) {
      for (const side of m.prepared)
        this.move(
          m.id + side + 'cancel',
          side,
          'reserved',
          side === m.source ? m.merchant : 'free',
          side === m.source ? m.gross : m.net,
        );
      this.state.live = undefined;
    }
  }
  settle(side: Side) {
    const m = this.state.live!;
    if (m.decision !== 'commit') throw Error('no entitlement');
    const src = side === m.source;
    this.move(
      m.id + side + 'paid',
      side,
      'reserved',
      src ? 'provisional' : m.merchant,
      src ? m.gross : m.net,
    );
    m.paid.add(side);
  }
  complete(id: string) {
    if (this.state.log.has(id + 'owned')) return;
    const m = this.state.live;
    if (!m || m.id !== id) throw Error('no such live fill');
    if (m.paid.size !== 2) throw Error('missing paid receipt');
    this.move(m.id + 'owned', m.source, 'provisional', 'free', m.gross - m.fee);
    this.move(m.id + 'fee', m.source, 'provisional', 'operatorPayable', m.fee);
    this.state.live = undefined;
  }
  lock(maker: string, shares: bigint) {
    if (
      (this.state.shares.get(maker) ?? 0n) -
        (this.state.locked.get(maker) ?? 0n) <
      shares
    )
      throw Error('shares locked');
    this.state.locked.set(maker, (this.state.locked.get(maker) ?? 0n) + shares);
  }
  exit(id: string, maker: string) {
    if (this.state.used.has(id)) return;
    if (this.state.live || this.state.transit) throw Error('epoch pending');
    const units = this.state.locked.get(maker)!,
      supply = this.supply();
    for (const side of ['base', 'uni'] as const)
      this.move(
        id + side,
        side,
        'free',
        'claim/' + maker,
        (this.balance(side, 'free') * units) / supply,
        'register',
      );
    this.state.shares.set(maker, this.state.shares.get(maker)! - units);
    this.state.locked.delete(maker);
    this.state.used.add(id);
  }
  sendRail(id: string, source: Side, principal: bigint, maxCost: bigint) {
    if (
      this.state.live ||
      this.state.transit ||
      this.state.used.has(id) ||
      principal <= 0n ||
      maxCost < 0n ||
      principal > 1000000000n ||
      maxCost > principal
    )
      throw Error('rail bounds');
    this.move(id + 'send', source, 'free', 'rail', principal);
    this.state.used.add(id);
    this.state.transit = { id, source, principal, maxCost };
  }
  arrive(id: string, received: bigint, cost: bigint, actor = 'pilot-rail') {
    if (actor !== 'pilot-rail') throw Error('rail identity');
    if (this.state.log.has(id + 'arrival')) return;
    const t = this.state.transit;
    if (
      !t ||
      t.id !== id ||
      cost < 0n ||
      cost > t.maxCost ||
      received < 0n ||
      received + cost > t.principal
    )
      throw Error('rail bounds');
    const destination = opposite(t.source);
    if (this.balance(destination, 'rail') < received)
      throw Error('rail inventory');
    this.move(id + 'arrival', destination, 'rail', 'free', received, actor);
    this.move(id + 'expense', t.source, 'rail', 'expense', cost, actor);
    this.move(
      id + 'loss',
      t.source,
      'rail',
      'loss',
      t.principal - received - cost,
      actor,
    );
    this.state.transit = undefined;
  }
}
