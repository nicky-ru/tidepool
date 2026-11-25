import {
  encodeFunctionData,
  keccak256,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import type { FacilitatorEvmSigner } from '@x402/evm';
import type { CoordinationStore, Envelope } from './store.js';
export interface RawTransport {
  pendingNonce(): Promise<number>;
  fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  sign(envelope: Envelope): Promise<Hex>;
  broadcast(raw: Hex): Promise<Hex>;
  receipt(
    hash: Hex,
    paymentKey: string,
  ): Promise<{ status: string; logs?: readonly Log[] }>;
}
export class DurableBroadcaster {
  constructor(
    readonly store: CoordinationStore,
    readonly chainId: number,
    readonly sponsor: Address,
    readonly transport: RawTransport,
    readonly maxFeePerGas = 100_000_000_000n,
  ) {}
  async send(key: string, to: Address, data: Hex): Promise<Hex> {
    let row = await this.store.transaction(key);
    if (!row) {
      const [pending, fees] = await Promise.all([
        this.transport.pendingNonce(),
        this.transport.fees(),
      ]);
      if (
        fees.maxFeePerGas > this.maxFeePerGas ||
        fees.maxPriorityFeePerGas > fees.maxFeePerGas
      )
        throw new Error('Gas sponsorship cap exceeded');
      row = await this.store.reserve(key, this.sponsor, this.chainId, pending, {
        chainId: this.chainId,
        to,
        data,
        gas: '200000',
        maxFeePerGas: fees.maxFeePerGas.toString(),
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
      });
    }
    if (
      row.envelope.chainId !== this.chainId ||
      row.envelope.to.toLowerCase() !== to.toLowerCase() ||
      row.envelope.data !== data
    )
      throw new Error('Persisted transaction terms mismatch');
    if (!row.raw) {
      const raw = await this.transport.sign(row.envelope);
      row = await this.store.signed(key, raw, keccak256(raw));
    }
    // A lost RPC response does not authorize another nonce. Receipt reconciliation follows.
    try {
      const returned = await this.transport.broadcast(row.raw!);
      if (returned !== row.hash)
        throw new Error('RPC transaction hash mismatch');
    } catch {
      /* The persisted hash remains the only permissible transaction. */
    }
    return row.hash!;
  }
}
export function durableSigner(
  reads: Omit<
    FacilitatorEvmSigner,
    'writeContract' | 'sendTransaction' | 'waitForTransactionReceipt'
  >,
  broadcaster: DurableBroadcaster,
  key: string,
): FacilitatorEvmSigner {
  return {
    ...reads,
    writeContract: async (args) => {
      if (args.functionName !== 'transferWithAuthorization' || args.dataSuffix)
        throw new Error('Unsupported sponsored call');
      return broadcaster.send(
        key,
        args.address,
        encodeFunctionData({
          abi: args.abi as Abi,
          functionName: args.functionName,
          args: args.args,
        }),
      );
    },
    sendTransaction: async () => {
      throw new Error('Arbitrary calls are not sponsored');
    },
    waitForTransactionReceipt: async ({ hash }) =>
      broadcaster.transport.receipt(hash, key),
  };
}
