import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { setTimeout } from 'node:timers/promises';
import type { HardhatRuntimeEnvironment } from 'hardhat/types/hre';
import { formatEther, parseEther, type Address } from 'viem';
import { PendingPoolSnapshotError } from './pooled-testnet-configuration.js';
import { deployPooledTestnetStep } from './pooled-testnet-deploy.js';

const preBindOperatorSteps = [
  'coordinator',
  'share-register',
  'base-router',
  'unichain-router',
  'base-pool-vault',
  'unichain-pool-vault',
  'register-pool',
  'register-base-route',
  'register-unichain-route',
  'configure-share-limits',
  'base-corrective-vault',
  'unichain-corrective-vault',
  'base-admit-pool',
  'unichain-admit-pool',
  'base-admit-corrective',
  'unichain-admit-corrective',
  'base-set-corrective-target',
  'unichain-set-corrective-target',
  'fund-coordinator-reserve',
  'base-fund-router-reserve',
  'unichain-fund-router-reserve',
] as const;

const bindOperatorSteps = [
  'bind-base-pool-vault',
  'bind-unichain-pool-vault',
  'bind-base-corrective-vault',
  'bind-unichain-corrective-vault',
] as const;

const automatorSteps = [
  'automator',
  'set-automator',
  'fund-automator-reserve',
  'automator-subscribe-base',
  'automator-subscribe-unichain',
  'automator-floor-base',
  'automator-floor-unichain',
] as const;

async function ask(prompt: string) {
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await Promise.race([
      ui.question(prompt),
      once(ui, 'close').then(() => ''),
    ]);
    return answer.trim();
  } finally {
    ui.close();
  }
}

export async function runPooledOperatorSetup(
  hre: HardhatRuntimeEnvironment,
  { release, operator }: { release: string; operator: Address },
) {
  const hasAutomator =
    release === 'pooled-testnet-003' || release === 'pooled-testnet-004';
  if (release !== 'pooled-testnet-002' && !hasAutomator)
    throw new Error(
      'Use --release pooled-testnet-002, pooled-testnet-003, or pooled-testnet-004 for operator-setup',
    );
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Run operator-setup in an interactive terminal');

  const steps = hasAutomator
    ? [...preBindOperatorSteps, ...automatorSteps, ...bindOperatorSteps]
    : [...preBindOperatorSteps, ...bindOperatorSteps];
  for (const [index, step] of steps.entries()) {
    console.log(`\n[${index + 1}/${steps.length}] ${step}`);
    const receipt = await deployPooledTestnetStep(hre, {
      release,
      operator,
      step,
      broadcast: true,
      approve: async () =>
        /^y(es)?$/i.test(await ask('Broadcast this transaction? [y/N] ')),
      requestReserve: async (network, balance) => {
        const unit = network === 'lasna' ? 'lREACT' : 'ETH';
        console.log(`Operator has ${formatEther(balance)} ${unit} available.`);
        const amount = await ask(
          `Reserve deposit in ${unit} (blank to stop): `,
        );
        if (!amount) return;
        if (!/^\d+(?:\.\d{1,18})?$/.test(amount) || parseEther(amount) <= 0n)
          throw new Error(
            `Enter a positive ${unit} amount with up to 18 decimal places`,
          );
        return parseEther(amount).toString();
      },
    });
    if (!receipt) {
      console.log(
        `Stopped at ${step}. Rerun to resume from confirmed receipts.`,
      );
      return;
    }
  }

  for (let attempt = 1; ; attempt++) {
    try {
      await deployPooledTestnetStep(hre, {
        release,
        operator,
        step: 'export-manifest',
        broadcast: false,
      });
      return;
    } catch (error) {
      if (!(error instanceof PendingPoolSnapshotError) || attempt >= 6)
        throw error;
      console.log(`${error.message}. Checking again in 5 seconds.`);
      await setTimeout(5000);
    }
  }
}
