import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const source = await readFile(
  'packages/contracts/contracts/interfaces/Protocol.sol',
);
const names = ['IRouter', 'IVault', 'ICoordinator', 'ProtocolCodec'];
const interfaces = {};
for (const name of names) {
  const artifact = JSON.parse(
    await readFile(
      `packages/contracts/artifacts/contracts/interfaces/Protocol.sol/${name}.json`,
      'utf8',
    ),
  );
  interfaces[name] = sha256(JSON.stringify(artifact.abi));
}
await writeFile(
  'docs/interface-manifest.json',
  JSON.stringify(
    { revision: 1, sourceSha256: sha256(source), interfaces },
    null,
    2,
  ) + '\n',
);
