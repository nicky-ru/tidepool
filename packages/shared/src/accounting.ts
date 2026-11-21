// Executable reference model; Solidity implementation must satisfy independent traces.
export interface Position {
  block: bigint;
  index: bigint;
}
export interface Credit {
  id: string;
  at: Position;
  amount: bigint;
}
export function comparePosition(a: Position, b: Position): number {
  return a.block === b.block
    ? a.index === b.index
      ? 0
      : a.index < b.index
        ? -1
        : 1
    : a.block < b.block
      ? -1
      : 1;
}
export class AccountingReference {
  baseline: { balance: bigint; at: Position } | null = null;
  journal: Credit[] = [];
  uncertain: Position | null = null;
  constructor(readonly limit = 64) {}
  incoming(credit: Credit, managed = false): void {
    if (this.baseline && comparePosition(credit.at, this.baseline.at) <= 0)
      return;
    if (this.journal.some((c) => c.id === credit.id)) return;
    if (managed || this.journal.length >= this.limit) {
      if (!this.uncertain || comparePosition(credit.at, this.uncertain) > 0)
        this.uncertain = credit.at;
      return;
    }
    if (this.journal.some((c) => comparePosition(c.at, credit.at) === 0)) {
      if (!this.uncertain || comparePosition(credit.at, this.uncertain) > 0)
        this.uncertain = credit.at;
      return;
    }
    this.journal.push(credit);
  }
  snapshot(balance: bigint, at: Position): void {
    if (balance < 0n) throw new Error('Negative balance');
    if (this.baseline && comparePosition(at, this.baseline.at) <= 0) return;
    this.baseline = { balance, at };
    this.journal = this.journal.filter((c) => comparePosition(c.at, at) > 0);
    if (this.uncertain && comparePosition(at, this.uncertain) >= 0)
      this.uncertain = null;
  }
  get ready(): boolean {
    return this.baseline !== null && this.uncertain === null;
  }
  get observed(): bigint | null {
    return this.baseline
      ? this.baseline.balance + this.journal.reduce((s, c) => s + c.amount, 0n)
      : null;
  }
}
