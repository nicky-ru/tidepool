import { readFile, writeFile } from 'node:fs/promises';
const [input, output] = process.argv.slice(2);
if (!input || !output)
  throw new Error(
    'Usage: node scripts/export-evidence.mjs <evidence.json> <report.md>',
  );
const data = JSON.parse(await readFile(input, 'utf8'));
const required = ['sourceCommit', 'chainId', 'scenario', 'status'];
for (const row of data.records) {
  for (const key of required) if (!row[key]) throw new Error(`Missing ${key}`);
  if (
    row.status === 'PASS' &&
    (!row.transactions?.length || row.mode !== 'live')
  )
    throw new Error('Live PASS requires actual transaction evidence');
}
const report = [
  '# Live evidence',
  '',
  ...data.records.flatMap((r) => [
    `## ${r.scenario} — ${r.status}`,
    '',
    `Chain ${r.chainId}; source ${r.sourceCommit}; mode ${r.mode ?? 'NOT RUN'}.`,
    ...(r.transactions ?? []).map((t) => `- ${t.phase}: ${t.hash}`),
    '',
  ]),
].join('\n');
await writeFile(output, report);
