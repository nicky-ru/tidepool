import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export async function withDashboardFixture(
  runTest: (url: string) => Promise<void>,
  mode: 'settlement' | 'onboarding' = 'settlement',
) {
  const cwd = new URL('../', import.meta.url);
  const require = createRequire(new URL('package.json', cwd));
  const packagePath = require.resolve('hardhat/package.json');
  const { bin } = require(packagePath) as { bin: { hardhat: string } };
  // Spawn the package's CLI directly so teardown stops the server process.
  const child = spawn(
    process.execPath,
    [
      resolve(dirname(packagePath), bin.hardhat),
      'run',
      'scripts/dashboard-fixture.ts',
    ],
    {
      cwd,
      env: { ...process.env, DASHBOARD_FIXTURE_MODE: mode },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const output: string[] = [];
  const lines = createInterface({ input: child.stdout });
  child.stderr
    .setEncoding('utf8')
    .on('data', (chunk: string) => output.push(chunk));
  let startupTimer: NodeJS.Timeout | undefined;
  const ready = new Promise<string>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      reject(
        new Error(
          `Hardhat fixture stopped (${signal ?? code})\n${output.join('')}`,
        ),
      );
    });
    lines.on('line', (line) => {
      output.push(`${line}\n`);
      const url = /^REACTIVE402_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)$/.exec(
        line,
      )?.[1];
      if (url) resolve(url);
    });
    startupTimer = setTimeout(() => {
      reject(
        new Error(`Hardhat fixture did not become ready\n${output.join('')}`),
      );
    }, 45_000);
  });
  try {
    const url = await ready;
    clearTimeout(startupTimer);
    await runTest(url);
  } finally {
    clearTimeout(startupTimer);
    child.kill('SIGTERM');
    const forceExit = setTimeout(() => child.kill('SIGKILL'), 3_000);
    try {
      await closed;
    } finally {
      clearTimeout(forceExit);
      lines.close();
    }
  }
}
