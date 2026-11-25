import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';
import type { Address } from 'viem';

export type PooledArgs = readonly (
  string | bigint | boolean | readonly (string | bigint | boolean)[]
)[];

function ignitionArgs(args: PooledArgs) {
  return args.map((arg) => (typeof arg === 'object' ? [...arg] : arg));
}

export function pooledCreation(contract: string, args: PooledArgs) {
  return buildModule('PooledCreation', (m) => ({
    instance: m.contract(contract, ignitionArgs(args)),
  }));
}

export function pooledAttachment(contract: string, target: Address) {
  return buildModule('PooledAttachment', (m) => ({
    instance: m.contractAt(contract, target),
  }));
}

export function pooledConfiguration(
  contract: string,
  target: Address,
  method: string,
  args: PooledArgs,
  value: bigint,
) {
  return buildModule('PooledConfiguration', (m) => {
    const instance = m.contractAt(contract, target);
    m.call(instance, method, ignitionArgs(args), { value });
    return { instance };
  });
}
