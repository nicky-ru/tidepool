import assert from 'node:assert/strict';
import { test } from 'node:test';
import { network } from 'hardhat';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

void test('v0.2 signing domains match three independent local chains', async () => {
  const domains = [];
  for (const { name } of profile.networks) {
    const chain = await network.create({ network: name });
    try {
      const client = await chain.viem.getPublicClient();
      domains.push(await client.getChainId());
    } finally {
      await chain.close();
    }
  }
  assert.deepEqual(domains, [31337, 31338, 31339]);
  assert.deepEqual(profile.pool.chainIds, domains.slice(0, 2));
});
