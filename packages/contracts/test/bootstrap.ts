import { test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
void test('viem deploys and reads compiled contract', async () => {
  const { viem } = await network.create();
  const b = await viem.deployContract('Bootstrap');
  assert.equal(await b.read.net([10000000n]), 9950000n);
  await assert.rejects(b.read.net([1n]));
});
