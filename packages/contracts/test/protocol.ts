import { test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { hashMatch } from '@reactive402/shared';
import { fixture } from '@reactive402/testkit';
void test('compiled Solidity and shared hash bind every immutable field', async () => {
  const { viem } = await network.create();
  const codec = await viem.deployContract('ProtocolCodec');
  const terms = fixture('committed').current!.terms;
  assert.equal(await codec.read.hashMatch([terms]), hashMatch(terms));
  for (const key of Object.keys(terms) as (keyof typeof terms)[]) {
    const value = terms[key];
    const changed = {
      ...terms,
      [key]:
        typeof value === 'bigint'
          ? value + 1n
          : '0x0000000000000000000000000000000000000999',
    };
    assert.notEqual(hashMatch(changed), hashMatch(terms));
    assert.equal(await codec.read.hashMatch([changed]), hashMatch(changed));
  }
});
