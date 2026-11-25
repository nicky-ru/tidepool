import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { network } from 'hardhat';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };
import { deployPooledLocal } from './pooled-local.js';

const coordinator = profile.networks.find((n) => n.role === 'coordinator')!;
const payment = profile.networks.filter((n) => n.role === 'payment');
const connections = [];
try {
  for (const { name } of [coordinator, ...payment])
    connections.push(await network.create(name + 'Rpc'));
  const manifest = await deployPooledLocal({
    coordinatorChain: connections[0]!,
    paymentChains: connections.slice(1),
  });
  const directory = new URL(
    '../../../reports/v02/' + manifest.deploymentId + '/',
    import.meta.url,
  );
  await mkdir(directory, { recursive: true });
  const output = new URL('deployment.json', directory);
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n', {
    flag: 'wx',
  });
  console.log('Local deployment manifest:', fileURLToPath(output));
} finally {
  await Promise.all(connections.map((c) => c.close()));
}
