export function parseUsdc(value: string): bigint {
  if (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(value))
    throw new Error('Invalid USDC amount');
  const [whole, fraction = ''] = value.split('.');
  const amount = BigInt(whole!) * 1000000n + BigInt(fraction.padEnd(6, '0'));
  if (amount >= 2n ** 256n) throw new Error('USDC overflow');
  return amount;
}
export { abis } from './abis.js';
export * from './protocol.js';
export * from './accounting.js';
export {
  createViemTreasuryAdapter,
  type StaticChainMetadata,
} from './viem-adapter.js';
