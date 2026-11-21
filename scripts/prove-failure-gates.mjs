import { writeFile, unlink, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
const probes = [
  [
    'lint',
    'packages/shared/src/gate-probe.ts',
    'const unusedProbe = 1;\n',
    ['lint'],
  ],
  [
    'type',
    'packages/shared/src/gate-probe.ts',
    'export const probe: number = "wrong";\n',
    ['typecheck'],
  ],
  [
    'test',
    'packages/shared/src/gate-probe.test.ts',
    "import {test,expect} from 'vitest'; test('deliberate failure',()=>expect(1).toBe(2));\n",
    ['test'],
  ],
];
await mkdir('docs/evidence/bootstrap', { recursive: true });
for (const [name, file, source, args] of probes) {
  try {
    await writeFile(file, source, { flag: 'wx' });
    const result = spawnSync('pnpm', args, { encoding: 'utf8' });
    const output = result.stdout + result.stderr;
    await writeFile(`docs/evidence/bootstrap/negative-${name}.txt`, output);
    if (result.error || result.status === null || result.status === 0) {
      throw new Error(`${name} probe did not fail normally`);
    }
    console.log(`${name}: detected deliberate failure (exit ${result.status})`);
  } finally {
    await unlink(file);
  }
}
