import {
  hashMatch,
  SPREAD,
  type Address,
  type ChainBalances,
  type MatchTerms,
  type TreasurySnapshot,
  type TreasuryAdapter,
  type TreasuryAction,
  type TransactionRef,
} from '@reactive402/shared';
export const address = (n: number): Address =>
  `0x${n.toString(16).padStart(40, '0')}`;
export const fixtureNames = [
  'onboarding',
  'waiting',
  'threshold',
  'preparing',
  'committed',
  'one-leg-paid',
  'claimable',
  'cancelling',
  'depleted',
  'stale',
  'reconciliation',
] as const;
export type FixtureName = (typeof fixtureNames)[number];
export function fixture(name: FixtureName = 'waiting'): TreasurySnapshot {
  const ids = [84532, 11155111, 1301, 10, 2, 42161];
  const config = {
    revision: 1n,
    fetchedAt: 1_000,
    paused: false,
    preferredChainId: 84532,
    gross: 10_000_000n,
    threshold: 10_000_000n,
    merchant: address(1),
    maker: address(2),
    operator: address(3),
    coordinator: address(4),
    coordinatorChainId: 5318007,
    chains: ids.map((id, i) => ({
      chainId: id,
      name: [
        'Base Sepolia',
        'Ethereum Sepolia',
        'Unichain Sepolia',
        'Simulation 10',
        'Simulation 2',
        'Simulation 42161',
      ][i]!,
      network: `eip155:${id}` as const,
      token: address(100 + i),
      decimals: 6 as const,
      tokenName: 'USD Coin',
      tokenVersion: '2',
      router: address(200 + i),
      merchantVault: address(300 + i),
      makerVault: address(400 + i),
      callbackProxy: address(500 + i),
      explorer: 'https://example.invalid',
      startBlock: 0n,
      readiness: 'READY' as const,
      acceptedForPayments: true,
      enabledForSweep: true,
    })),
  };
  const balances: ChainBalances[] = ids.map((chainId) => ({
    chainId,
    merchant: { kind: 'known', value: chainId === 1301 ? 9_990_000n : 0n },
    maker: { kind: 'known', value: 50_000_000n },
    merchantReserved: 0n,
    makerReserved: 0n,
    native: { kind: 'known', value: 10n ** 17n },
    feeReserve: { kind: 'known', value: 10n ** 16n },
    debt: { kind: 'known', value: 0n },
  }));
  const snapshot: TreasurySnapshot = {
    config,
    balances,
    current: null,
    history: [],
    mode: 'simulation',
  };
  if (name === 'onboarding') {
    snapshot.config.paused = true;
    snapshot.config.chains = snapshot.config.chains.map((c) => ({
      ...c,
      readiness: 'UNREGISTERED',
    }));
  }
  if (name === 'reconciliation')
    snapshot.config.chains[2]!.readiness = 'NEEDS_RECONCILIATION';
  if (name === 'stale') config.fetchedAt = -100_000;
  if (name === 'threshold')
    balances[2]!.merchant = { kind: 'known', value: 10_000_000n };
  if (name === 'depleted') {
    balances[0]!.maker = { kind: 'known', value: 0n };
    balances[2]!.merchant = { kind: 'known', value: 25_000_000n };
  }
  if (
    [
      'preparing',
      'committed',
      'one-leg-paid',
      'claimable',
      'cancelling',
    ].includes(name)
  ) {
    const source = config.chains[2]!,
      destination = config.chains[0]!;
    const terms: MatchTerms = {
      coordinatorChainId: 5318007n,
      coordinator: address(4),
      nonce: 1n,
      revision: 1n,
      sourceChainId: 1301n,
      destinationChainId: 84532n,
      sourceRouter: source.router,
      destinationRouter: destination.router,
      sourceToken: source.token,
      destinationToken: destination.token,
      sourceMerchant: source.merchantVault,
      sourceMaker: source.makerVault,
      destinationMerchant: destination.merchantVault,
      destinationMaker: destination.makerVault,
      gross: 10_000_000n,
      net: 10_000_000n - SPREAD,
      spread: SPREAD,
      deadline: 301n,
    };
    const cancelled = name === 'cancelling',
      preparing = name === 'preparing';
    snapshot.current = {
      id: hashMatch(terms),
      terms,
      state: cancelled ? 'CANCELLING' : preparing ? 'PREPARING' : 'COMMITTED',
      decision: cancelled ? 'CANCEL' : preparing ? 'NONE' : 'COMMIT',
      source:
        name === 'one-leg-paid' || name === 'claimable' ? 'PAID' : 'PREPARED',
      destination: name === 'claimable' ? 'COMMITTED_UNPAID' : 'PREPARED',
      stalled: !preparing && !cancelled,
      transactions: [],
    };
    balances[2]!.merchant = { kind: 'known', value: 10_000_000n };
    balances[2]!.merchantReserved = 10_000_000n;
    balances[0]!.makerReserved = 9_950_000n;
    if (snapshot.current.source === 'PAID') {
      balances[2]!.merchant = { kind: 'known', value: 0n };
      balances[2]!.merchantReserved = 0n;
    }
  }
  return snapshot;
}
export class MockTreasuryAdapter implements TreasuryAdapter {
  private nonce = 0;
  constructor(
    public snapshot = fixture(),
    readonly now = () => 1000,
  ) {}
  async read() {
    return structuredClone(this.snapshot);
  }
  async submit(
    action: TreasuryAction,
    account: Address,
  ): Promise<TransactionRef> {
    const s = this.snapshot;
    if (account.toLowerCase() !== s.config.merchant.toLowerCase())
      throw new Error('Admitted merchant required');
    if (action.kind === 'pause') s.config.paused = true;
    else if (action.kind === 'resume') {
      if (s.config.chains.some((c) => c.readiness !== 'READY'))
        throw new Error('Reconcile first');
      s.config.paused = false;
    } else if (action.kind === 'configure') {
      if (!s.config.paused || s.current)
        throw new Error('Pause and resolve match first');
      if (action.gross < 5_000_000n || action.threshold < action.gross)
        throw new Error('Invalid lot/threshold');
      s.config = {
        ...s.config,
        ...action,
        revision: s.config.revision + 1n,
        chains: s.config.chains.map((c) => ({
          ...c,
          acceptedForPayments: action.accepted.includes(c.chainId),
          enabledForSweep: action.sweepEnabled.includes(c.chainId),
          readiness: 'INITIALIZING',
        })),
      };
    } else if (action.kind === 'createVault' || action.kind === 'reconcile') {
      const c = s.config.chains.find((c) => c.chainId === action.chainId);
      if (!c) throw new Error('Unknown chain');
      c.readiness = 'READY';
    } else if (action.kind === 'withdraw') {
      const b = s.balances.find((b) => b.chainId === action.chainId);
      if (
        !b ||
        b.merchant.kind !== 'known' ||
        action.amount < 0n ||
        b.merchant.value - b.merchantReserved < action.amount
      )
        throw new Error('Insufficient free balance');
      const c = s.config.chains.find((c) => c.chainId === action.chainId)!;
      if (action.recipient.toLowerCase() !== c.merchantVault.toLowerCase()) {
        if (action.recipient.toLowerCase() === c.makerVault.toLowerCase()) {
          if (b.maker.kind !== 'known')
            throw new Error('Maker balance unavailable');
          b.maker.value += action.amount;
        }
        b.merchant.value -= action.amount;
      }
    } else if (action.kind === 'expire') {
      if (s.current?.decision !== 'NONE')
        throw new Error('Commit cannot expire');
      if (BigInt(Math.floor(this.now() / 1000)) < s.current.terms.deadline)
        throw new Error('Prepare deadline not reached');
      s.current.decision = 'CANCEL';
      s.current.state = 'CANCELLING';
    } else if (action.kind === 'claim') {
      const m = s.current;
      if (!m || m.id !== action.matchId) throw new Error('No entitlement');
      const source = BigInt(action.chainId) === m.terms.sourceChainId;
      if (!source && BigInt(action.chainId) !== m.terms.destinationChainId)
        throw new Error('Wrong claim chain');
      if ((source ? m.source : m.destination) !== 'COMMITTED_UNPAID')
        throw new Error('No entitlement');
      const b = s.balances.find((b) => b.chainId === action.chainId);
      if (!b || b.merchant.kind !== 'known' || b.maker.kind !== 'known')
        throw new Error('Balances unavailable');
      if (source) {
        b.merchant.value -= m.terms.gross;
        b.maker.value += m.terms.gross;
        b.merchantReserved = 0n;
        m.source = 'PAID';
      } else {
        b.maker.value -= m.terms.net;
        b.merchant.value += m.terms.net;
        b.makerReserved = 0n;
        m.destination = 'PAID';
      }
      if (m.source === 'PAID' && m.destination === 'PAID') {
        m.state = 'COMPLETED';
        s.history.push(m);
        s.current = null;
      }
    } else if (action.kind === 'coverDebt') {
      const b = s.balances.find((b) => b.chainId === action.chainId);
      if (b) b.debt = { kind: 'known', value: 0n };
    } else if (action.kind === 'fundFees') {
      const b = s.balances.find((b) => b.chainId === action.chainId);
      if (b && b.feeReserve.kind === 'known')
        b.feeReserve.value += action.amount;
    } else if (
      action.kind === 'retryDecision' ||
      action.kind === 'requestStatus'
    ) {
      if (!s.current) throw new Error('No active match');
    }
    this.nonce++;
    return {
      chainId:
        'chainId' in action ? action.chainId : s.config.coordinatorChainId,
      hash: `0x${this.nonce.toString(16).padStart(64, '0')}`,
    };
  }
  async receipt() {
    return 'confirmed' as const;
  }
  async history(cursor: number, limit: number) {
    const items = this.snapshot.history.slice(
      cursor,
      cursor + Math.min(limit, 50),
    );
    return {
      items,
      next:
        cursor + items.length < this.snapshot.history.length
          ? cursor + items.length
          : null,
    };
  }
}

export * from './state-reference.js';
