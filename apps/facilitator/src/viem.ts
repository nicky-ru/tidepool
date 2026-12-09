import {
  type Abi,
  type LocalAccount,
  type PublicClient,
  type TypedDataDefinition,
  verifyTypedData,
} from 'viem';
import type { FacilitatorEvmSigner } from '@x402/evm';
import { DurableBroadcaster, durableSigner } from './signer.js';
import type { CoordinationStore } from './store.js';
import type { NetworkSigner } from './engine.js';
export function makeViemNetworkSigner(
  chainId: number,
  account: LocalAccount,
  client: PublicClient,
  store: CoordinationStore,
): NetworkSigner {
  if (client.chain?.id !== chainId)
    throw new Error('RPC client chain mismatch');
  const broadcaster = new DurableBroadcaster(store, chainId, account.address, {
    pendingNonce: () =>
      client.getTransactionCount({
        address: account.address,
        blockTag: 'pending',
      }),
    fees: async () => {
      const fees = await client.estimateFeesPerGas();
      return {
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      };
    },
    sign: (e) =>
      account.signTransaction({
        chainId: e.chainId,
        nonce: e.nonce,
        to: e.to,
        data: e.data,
        gas: BigInt(e.gas),
        maxFeePerGas: BigInt(e.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(e.maxPriorityFeePerGas),
        type: 'eip1559',
      }),
    broadcast: (raw) =>
      client.sendRawTransaction({ serializedTransaction: raw }),
    receipt: async (hash, paymentKey) => {
      const r = await client.waitForTransactionReceipt({
        hash,
        timeout: 25_000,
        retryCount: 2,
      });
      await store.recordSponsorship?.(paymentKey, {
        chainId,
        transactionHash: hash,
        blockNumber: r.blockNumber.toString(),
        blockHash: r.blockHash,
        nativeFee: (r.gasUsed * r.effectiveGasPrice).toString(),
        status: r.status,
      });
      return { status: r.status, logs: r.logs };
    },
  });
  const reads: Omit<
    FacilitatorEvmSigner,
    'writeContract' | 'sendTransaction' | 'waitForTransactionReceipt'
  > = {
    getAddresses: () => [account.address],
    readContract: (args) =>
      client.readContract({ ...args, abi: args.abi as Abi }),
    verifyTypedData: (args) =>
      verifyTypedData(
        args as TypedDataDefinition & {
          address: `0x${string}`;
          signature: `0x${string}`;
        },
      ),
    getCode: (args) => client.getCode(args),
  };
  return {
    network: `eip155:${chainId}`,
    signer: (key) => durableSigner(reads, broadcaster, key),
    resume: async (key) => {
      const row = await store.transaction(key);
      if (row?.raw)
        await broadcaster.send(key, row.envelope.to, row.envelope.data);
    },
  };
}
