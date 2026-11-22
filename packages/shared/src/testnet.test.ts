import { expect, test } from 'vitest';
import {
  createPublicClient,
  custom,
  domainSeparator,
  encodeAbiParameters,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Hex,
  type PublicClient,
} from 'viem';
import { readTestnetPaymentMetadata, testnetDeployment } from './testnet.js';

function tokenClients(mismatch?: number): ReadonlyMap<number, PublicClient> {
  return new Map(
    testnetDeployment.chains.map(({ chainId, name, token }) => {
      const domain = {
        name: `${name} test token`,
        version: '2',
        chainId,
        verifyingContract: token,
      };
      const responses = new Map<Hex, Hex>([
        [
          toFunctionSelector('name()'),
          encodeAbiParameters([{ type: 'string' }], [domain.name]),
        ],
        [
          toFunctionSelector('version()'),
          encodeAbiParameters([{ type: 'string' }], [domain.version]),
        ],
        [
          toFunctionSelector('decimals()'),
          encodeAbiParameters([{ type: 'uint8' }], [6]),
        ],
        [
          toFunctionSelector('DOMAIN_SEPARATOR()'),
          chainId === mismatch ? zeroHash : domainSeparator({ domain }),
        ],
      ]);
      return [
        chainId,
        createPublicClient({
          transport: custom({
            async request({ method, params }) {
              if (method === 'eth_chainId') return toHex(chainId);
              if (method === 'eth_blockNumber') return '0x64';
              if (method !== 'eth_call') throw new Error(method);
              const [call, block] = params as [
                { to: string; data: Hex },
                string,
              ];
              expect(call.to.toLowerCase()).toBe(token.toLowerCase());
              expect(block).toBe('0x64');
              const response = responses.get(call.data);
              if (response === undefined) throw new Error('Unknown token call');
              return response;
            },
          }),
        }),
      ];
    }),
  );
}

test('loads a verified signing name from each canonical manifest token', async () => {
  const chains = await readTestnetPaymentMetadata(tokenClients());
  expect(
    chains.map(({ name, tokenName }) => tokenName === `${name} test token`),
  ).toEqual([true, true, true]);
});

test('rejects payment metadata when one canonical token domain is inconsistent', async () => {
  await expect(readTestnetPaymentMetadata(tokenClients(1301))).rejects.toThrow(
    'Could not verify USDC signing domain on Unichain Sepolia',
  );
});
