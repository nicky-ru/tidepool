import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  type Address,
} from 'viem';
import {
  parsePooledDeployment,
  pooledAbis,
  type PooledTreasuryView,
} from '@reactive402/shared/pooled';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

const workspace = new URL('../../../', import.meta.url);
const contracts = ['--filter', '@reactive402/contracts'];

export async function withPooledBrowser<T>(
  test: (fixture: Awaited<ReturnType<typeof start>>) => Promise<T>,
) {
  const processes: ReturnType<typeof launch>[] = [];
  function processFor(args: string[], env: NodeJS.ProcessEnv = {}) {
    const process = launch(args, env);
    processes.push(process);
    return process;
  }
  async function start() {
    const urls = new Map<number, string>();
    for (const { name, port, chainId } of profile.networks) {
      urls.set(chainId, `http://127.0.0.1:${port}`);
      const node = processFor([
        ...contracts,
        'exec',
        'hardhat',
        '--network',
        name,
        'node',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
      ]);
      await waitFor(() => node.output().includes('Started HTTP'), [node]);
    }
    const deployed = await processFor([
      ...contracts,
      'deploy:pooled-local',
    ]).success();
    const path = /^Local deployment manifest: (.+)$/m.exec(deployed)?.[1];
    if (!path) throw new Error('Missing deployment manifest');
    const deployment = parsePooledDeployment(await readFile(path, 'utf8'));
    const env = {
      POOLED_DEPLOYMENT: path,
      RPC_URLS_JSON: JSON.stringify(Object.fromEntries(urls)),
      POOLED_MERCHANT_URL: 'http://127.0.0.1:3001',
      FACILITATOR_URL: 'http://127.0.0.1:3002',
      POOLED_TREASURY_URL: 'http://127.0.0.1:3003',
      POOLED_TREASURY_PORT: '3003',
    };
    await processFor([...contracts, 'setup:pooled-services'], env).success();
    function serviceArgs(pkg: string, role: string, source: string) {
      return [
        '--filter',
        '@reactive402/' + pkg,
        'exec',
        'node',
        '--env-file=' + join(dirname(path!), 'services', role + '.env'),
        '--import',
        'tsx',
        'src/' + source + '.ts',
      ];
    }
    const services = [
      processFor([...contracts, 'relay:pooled-local'], env),
      processFor(serviceArgs('facilitator', 'facilitator', 'local'), {
        ...env,
        PORT: '3002',
      }),
      processFor(serviceArgs('merchant-api', 'merchant', 'local'), {
        ...env,
        PORT: '3001',
      }),
      processFor(
        serviceArgs('merchant-api', 'treasury', 'pooled-treasury-local'),
        env,
      ),
    ];
    const web = processFor(
      [
        '--filter',
        '@reactive402/web',
        'dev',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
      ],
      env,
    );
    const appUrl = () => /http:\/\/127\.0\.0\.1:\d+\//.exec(web.output())?.[0];
    await waitFor(appUrl, [web]);
    const treasury = async () => {
      const response = await fetch('http://127.0.0.1:3003/treasury');
      if (!response.ok) throw new Error('Treasury is synchronizing');
      return (await response.json()) as PooledTreasuryView;
    };
    await waitFor(async () => {
      const view = await treasury();
      return (
        view.deploymentId === deployment.deploymentId &&
        view.inventory.length === 2
      );
    }, services);

    function chainAt(chainId: number) {
      const url = urls.get(chainId);
      if (!url) throw new Error('Unknown fixture chain');
      const chain = defineChain({
        id: chainId,
        name: 'Local ' + chainId,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [url] } },
      });
      return {
        reader: createPublicClient({ chain, transport: http(url) }),
        writer: createWalletClient({
          account: deployment.operator,
          chain,
          transport: http(url),
        }),
      };
    }
    const coordinator = chainAt(deployment.coordinator.chainId);
    const register = {
      abi: pooledAbis.PoolShareRegister,
      address: deployment.pool.shareRegister,
    };
    async function advanceEpoch() {
      const { reader, writer } = coordinator;
      const epoch = await reader.readContract({
        ...register,
        functionName: 'epoch',
      });
      await reader.waitForTransactionReceipt({
        hash: await writer.writeContract({
          ...register,
          functionName: 'closeEpoch',
        }),
      });
      await waitFor(async () => {
        const hash = await writer.writeContract({
          ...register,
          functionName: 'priceEpoch',
        });
        return (
          (await reader.waitForTransactionReceipt({ hash })).status ===
          'success'
        );
      }, services);
      await waitFor(
        async () =>
          (await reader.readContract({
            ...register,
            functionName: 'phase',
          })) === 0 &&
          (await reader.readContract({ ...register, functionName: 'epoch' })) >
            epoch,
        services,
      );
    }
    const tokenAbi = parseAbi([
      'function mint(address,uint256)',
      'function setBlockedSender(address)',
    ]);
    async function addBaseReceipts(vault: Address, amount: bigint) {
      const route = deployment.routes[0]!;
      const { reader, writer } = chainAt(route.chainId);
      const hash = await writer.writeContract({
        abi: tokenAbi,
        address: route.token,
        functionName: 'mint',
        args: [vault, amount],
      });
      return reader.waitForTransactionReceipt({ hash });
    }
    async function blockDestinationTransfers(blocked: boolean) {
      const destination = deployment.routes[1]!;
      const { reader, writer } = chainAt(destination.chainId);
      const hash = await writer.writeContract({
        abi: tokenAbi,
        address: destination.token,
        functionName: 'setBlockedSender',
        args: [
          blocked
            ? destination.poolVault
            : '0x0000000000000000000000000000000000000000',
        ],
      });
      return reader.waitForTransactionReceipt({ hash });
    }
    async function pauseCoordinator(value: boolean) {
      const { reader, writer } = coordinator;
      const hash = await writer.writeContract({
        abi: pooledAbis.PooledCoordinator,
        address: deployment.coordinator.address,
        functionName: 'setPaused',
        args: [deployment.pool.poolId, value],
      });
      return reader.waitForTransactionReceipt({ hash });
    }
    return {
      appUrl: appUrl()!,
      deployment,
      urls,
      treasury,
      advanceEpoch,
      blockDestinationTransfers,
      pauseCoordinator,
      addBaseReceipts,
      chainAt,
      buyReport: () =>
        processFor(
          serviceArgs('merchant-api', 'buyer', 'buyer'),
          env,
        ).success(),
    };
  }
  try {
    return await test(await start());
  } finally {
    await Promise.allSettled(processes.map((process) => process.stop()));
  }
}

function launch(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn('pnpm', args, {
    cwd: workspace,
    env: { ...process.env, ...env, NO_COLOR: '1' },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output = (output + chunk).slice(-12_000);
    });
  const closed = new Promise<number | null>((resolve) => {
    child.once('close', resolve);
    child.once('error', (err) => {
      output += err.message;
      resolve(null);
    });
  });
  const diagnostic = () => output.replace(/0x[0-9a-f]{64}/gi, '[hex]');
  return {
    output: () => output,
    assertRunning() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        throw new Error('A local process exited\n' + diagnostic());
    },
    async success() {
      if ((await closed) !== 0)
        throw new Error('Local command failed\n' + diagnostic());
      return output;
    },
    async stop() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return;
      function signal(sig: NodeJS.Signals) {
        try {
          process.kill(-child.pid!, sig);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
      }
      signal('SIGTERM');
      const fallback = setTimeout(() => signal('SIGKILL'), 2_500);
      try {
        await closed;
      } finally {
        clearTimeout(fallback);
      }
    },
  };
}

async function waitFor(
  condition: () => unknown | Promise<unknown>,
  processes: ReturnType<typeof launch>[],
) {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  do {
    processes.forEach((process) => process.assertRunning());
    try {
      if (await condition()) return;
    } catch (err) {
      lastError = err;
    }
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error('Local fixture did not reach the expected state', {
    cause: lastError,
  });
}
