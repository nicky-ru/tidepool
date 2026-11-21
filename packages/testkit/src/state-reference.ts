export type ReferenceDecision = 'NONE' | 'COMMIT' | 'CANCEL';
export class DecisionReference {
  decision: ReferenceDecision = 'NONE';
  prepared = [false, false];
  constructor(readonly deadline: number) {}
  ack(leg: 0 | 1, accepted: boolean, now: number) {
    if (this.decision !== 'NONE') return;
    if (!accepted || now >= this.deadline) {
      this.decision = 'CANCEL';
      return;
    }
    this.prepared[leg] = true;
    if (this.prepared.every(Boolean)) this.decision = 'COMMIT';
  }
  expire(now: number) {
    if (this.decision !== 'NONE' || now < this.deadline)
      throw new Error('Cannot expire');
    this.decision = 'CANCEL';
  }
}
export class LegReference {
  state: 'UNKNOWN' | 'PREPARED' | 'CANCELLED' | 'COMMITTED_UNPAID' | 'PAID' =
    'UNKNOWN';
  reserved = 0n;
  paid = 0n;
  prepare(amount: bigint) {
    if (this.state === 'UNKNOWN') {
      this.reserved = amount;
      this.state = 'PREPARED';
    }
  }
  decide(decision: Exclude<ReferenceDecision, 'NONE'>, transferWorks = true) {
    if (decision === 'CANCEL') {
      if (this.state === 'PAID' || this.state === 'COMMITTED_UNPAID')
        throw new Error('Irrevocable');
      this.reserved = 0n;
      this.state = 'CANCELLED';
      return;
    }
    if (this.state === 'PAID') return;
    if (this.state !== 'PREPARED' && this.state !== 'COMMITTED_UNPAID')
      throw new Error('Invalid commit');
    this.state = 'COMMITTED_UNPAID';
    if (transferWorks) {
      this.paid += this.reserved;
      this.reserved = 0n;
      this.state = 'PAID';
    }
  }
}
