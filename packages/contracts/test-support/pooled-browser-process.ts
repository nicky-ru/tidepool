import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  getAbiItem,
  http,
  parseAbi,
  parseAbiItem,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { abis } from '@reactive402/shared';
import {
  parsePooledDeployment,
  pooledAbis,
  pooledMerchantVault,
} from '@reactive402/shared/pooled';
import profile from '../../../docs/v0.2/local-profile.json' with { type: 'json' };

const workspace = new URL('../../../', import.meta.url);
const contracts = ['--filter', '@reactive402/contracts'];

export async function withPooledBrowser<T>(
  test: (fixture: Awaited<ReturnType<typeof start>>) => Promise<T>,
  extraPortOffset = Number(process.env.POOLED_TEST_PORT_OFFSET ?? 0),
) {
  const processes: ReturnType<typeof launch>[] = [];
  function processFor(args: string[], env: NodeJS.ProcessEnv = {}) {
    const process = launch(args, env);
    processes.push(process);
    return process;
  }
  async function start() {
    const urls = new Map<number, string>();
    const portOffset = 10_000 + extraPortOffset;
    const servicePort = (port: number) => String(port + extraPortOffset);
    await Promise.all(
      profile.networks.map(async ({ name, port, chainId }) => {
        const fixturePort = port + portOffset;
        urls.set(chainId, `http://127.0.0.1:${fixturePort}`);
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
          String(fixturePort),
        ]);
        await waitFor(() => node.output().includes('Started HTTP'), [node]);
      }),
    );
    const rpcEnv = {
      POOLED_BROWSER_RPC_PORT_OFFSET: String(portOffset),
      RPC_URLS_JSON: JSON.stringify(Object.fromEntries(urls)),
    };
    const deployed = await processFor(
      [...contracts, 'deploy:pooled-local'],
      rpcEnv,
    ).success();
    const path = /^Local deployment manifest: (.+)$/m.exec(deployed)?.[1];
    if (!path) throw new Error('Missing deployment manifest');
    const deployment = parsePooledDeployment(await readFile(path, 'utf8'));
    const env = {
      POOLED_DEPLOYMENT: path,
      ...rpcEnv,
      POOLED_MERCHANT_URL: 'http://127.0.0.1:' + servicePort(18301),
      FACILITATOR_URL: 'http://127.0.0.1:' + servicePort(18302),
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
        PORT: servicePort(18302),
      }),
      processFor(serviceArgs('merchant-api', 'merchant', 'local'), {
        ...env,
        PORT: servicePort(18301),
      }),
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
    await waitFor(async () => {
      const response = await fetch(
        env.POOLED_MERCHANT_URL + '/api/v02/agent/deployment',
      );
      return response.ok;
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
      'function balanceOf(address) view returns (uint256)',
      'function totalSupply() view returns (uint256)',
    ]);
    async function setDestinationCallbackDebt(amount: bigint) {
      const route = deployment.routes[1]!;
      const { reader, writer } = chainAt(route.chainId);
      const hash = await writer.writeContract({
        abi: parseAbi(['function setDebt(address,uint256)']),
        address: route.callbackProxy,
        functionName: 'setDebt',
        args: [route.router, amount],
      });
      return reader.waitForTransactionReceipt({ hash });
    }
    async function releaseAccounting() {
      const read = coordinator.reader;
      const blockNumber = (await read.getBlock()).number;
      const supply = await read.readContract({
        ...register,
        functionName: 'supply',
        blockNumber,
      });
      const positions = await Promise.all(
        deployment.providers.map(async (owner) => ({
          owner,
          shares: (
            await read.readContract({
              ...register,
              functionName: 'shares',
              args: [owner],
              blockNumber,
            })
          ).toString(),
        })),
      );
      assert.equal(
        positions.reduce((sum, p) => sum + BigInt(p.shares), 0n),
        supply,
      );
      const tokens = await Promise.all(
        deployment.routes.map(async (route) => {
          const { reader } = chainAt(route.chainId);
          const block = await reader.getBlock();
          const token = {
            address: route.token,
            abi: tokenAbi,
            blockNumber: block.number,
          };
          const transfer = parseAbiItem(
            'event Transfer(address indexed from,address indexed to,uint256 value)',
          );
          const logs = await reader.getLogs({
            address: route.token,
            event: transfer,
            strict: true,
            fromBlock: BigInt(route.startBlock),
            toBlock: block.number,
          });
          const replay = new Map<Address, bigint>();
          const add = (account: Address, delta: bigint) =>
            replay.set(account, (replay.get(account) ?? 0n) + delta);
          for (const {
            args: { from, to, value },
          } of logs) {
            add(from, -value);
            add(to, value);
          }
          const total = await reader.readContract({
            ...token,
            functionName: 'totalSupply',
          });
          assert.equal(total, -(replay.get(zeroAddress) ?? 0n));
          replay.delete(zeroAddress);
          const balances = await Promise.all(
            [...replay].map(async ([address, amount]) => {
              const actual = await reader.readContract({
                ...token,
                functionName: 'balanceOf',
                args: [address],
              });
              assert.equal(actual, amount);
              return { address, usdcAtomic: actual.toString() };
            }),
          );
          assert.equal(
            balances.reduce(
              (sum, balance) => sum + BigInt(balance.usdcAtomic),
              0n,
            ),
            total,
          );
          return {
            chainId: route.chainId,
            blockNumber: block.number.toString(),
            blockHash: block.hash,
            transferCount: logs.length,
            totalUsdcAtomic: total.toString(),
            balances,
          };
        }),
      );
      return {
        shareBlock: blockNumber.toString(),
        sharesAtomic: supply.toString(),
        positions,
        tokens,
      };
    }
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
    async function treasury() {
      const coord = coordinator.reader;
      const coordContract = {
        abi: pooledAbis.PooledCoordinator,
        address: deployment.coordinator.address,
      } as const;
      const [paused, coordFunding, openedLogs, policyLogs] = await Promise.all([
        coord.readContract({
          ...coordContract,
          functionName: 'paused',
          args: [deployment.pool.poolId],
        }),
        coord.readContract({
          ...coordContract,
          functionName: 'fundingStatus',
        }),
        coord.getLogs({
          address: deployment.coordinator.address,
          event: getAbiItem({
            abi: pooledAbis.PooledCoordinator,
            name: 'MatchOpened',
          }),
          fromBlock: BigInt(deployment.coordinator.startBlock),
          toBlock: 'latest',
          strict: true,
        }),
        coord.getLogs({
          address: deployment.coordinator.mandates,
          event: getAbiItem({
            abi: pooledAbis.TreasuryMandates,
            name: 'PolicyUpdated',
          }),
          fromBlock: BigInt(deployment.coordinator.startBlock),
          toBlock: 'latest',
          strict: true,
        }),
      ]);
      const decisions = ['NONE', 'COMMIT', 'CANCEL'] as const;
      const legStates = [
        'UNKNOWN',
        'PREPARED',
        'REJECTED',
        'CANCELLED',
        'COMMITTED_UNPAID',
        'PAID',
      ] as const;
      const intents = await Promise.all(
        openedLogs.map(async (l) => {
          const [dIdx, sIdx, dstIdx, allocated, terminal] =
            await coord.readContract({
              ...coordContract,
              functionName: 'matchStatus',
              args: [l.args.matchId],
            });
          const decision = decisions[dIdx] ?? 'NONE';
          const status = terminal
            ? decision === 'COMMIT'
              ? 'COMPLETED'
              : 'CANCELLED'
            : decision === 'COMMIT'
              ? 'COMMITTED'
              : 'PREPARING';
          return {
            matchId: l.args.matchId,
            terms: {
              ...l.args.terms,
              coordinatorChainId: l.args.terms.coordinatorChainId.toString(),
              intentNonce: l.args.terms.intentNonce.toString(),
              sourceOperatingFloor:
                l.args.terms.sourceOperatingFloor.toString(),
              quoteExpiresAt: l.args.terms.quoteExpiresAt.toString(),
              prepareDeadline: l.args.terms.prepareDeadline.toString(),
              merchantId: l.args.terms.merchantId,
              policyRevision: l.args.terms.policyRevision.toString(),
              sourceChainId: l.args.terms.sourceChainId.toString(),
              destinationChainId: l.args.terms.destinationChainId.toString(),
              grossDebit: l.args.terms.grossDebit.toString(),
              netCredit: l.args.terms.netCredit.toString(),
              operatorFee: l.args.terms.operatorFee.toString(),
              poolFee: l.args.terms.poolFee.toString(),
            },
            decision,
            status,
            source: legStates[sIdx] ?? 'UNKNOWN',
            destination: legStates[dstIdx] ?? 'UNKNOWN',
            allocated,
          };
        }),
      );
      const feeReserves = [
        {
          chainId: deployment.coordinator.chainId,
          target: deployment.coordinator.address,
          reserve: coordFunding[1].toString(),
          debt: coordFunding[2].toString(),
        },
      ];
      const merchantBalances: {
        merchantId: Hex;
        chainId: number;
        cash: string;
        free: string;
        reserved: string;
      }[] = [];
      const fees: { kind: 'allocated'; matchId: Hex; chainId: number }[] = [];
      for (const route of deployment.routes) {
        const rpc = chainAt(route.chainId).reader;
        const [rf, allocLogs] = await Promise.all([
          rpc.readContract({
            abi: pooledAbis.PooledRouter,
            address: route.router,
            functionName: 'fundingStatus',
          }),
          rpc.getLogs({
            address: route.router,
            event: getAbiItem({
              abi: pooledAbis.PooledRouter,
              name: 'SourceAllocated',
            }),
            fromBlock: BigInt(route.startBlock),
            toBlock: 'latest',
            strict: true,
          }),
        ]);
        feeReserves.push({
          chainId: route.chainId,
          target: route.router,
          reserve: rf[1].toString(),
          debt: rf[2].toString(),
        });
        for (const l of allocLogs)
          fees.push({
            kind: 'allocated',
            matchId: l.args.matchId,
            chainId: route.chainId,
          });
        for (const m of deployment.merchants) {
          const mv = pooledMerchantVault(route, m.merchantId);
          const [cash, free, reserved] = await Promise.all([
            rpc.readContract({
              abi: erc20Abi,
              address: route.token,
              functionName: 'balanceOf',
              args: [mv],
            }),
            rpc.readContract({
              abi: abis.Vault,
              address: mv,
              functionName: 'freeBalance',
            }),
            rpc.readContract({
              abi: abis.Vault,
              address: mv,
              functionName: 'reserved',
            }),
          ]);
          merchantBalances.push({
            merchantId: m.merchantId,
            chainId: route.chainId,
            cash: cash.toString(),
            free: free.toString(),
            reserved: reserved.toString(),
          });
        }
      }
      const merchantIds = new Set<Hex>(
        deployment.merchants.map((m) => m.merchantId),
      );
      for (const l of policyLogs) merchantIds.add(l.args.merchantId);
      const policies = [];
      for (const merchantId of merchantIds) {
        const rev = await coord.readContract({
          abi: pooledAbis.TreasuryMandates,
          address: deployment.coordinator.mandates,
          functionName: 'revision',
          args: [merchantId],
        });
        if (rev === 0n) continue;
        policies.push({ merchantId, revision: rev.toString() });
      }
      const unfunded = feeReserves.some(
        (r) => BigInt(r.debt) > 0n || BigInt(r.reserve) === 0n,
      );
      return {
        deploymentId: deployment.deploymentId,
        availability: paused
          ? 'treasury_paused'
          : unfunded
            ? 'native_funding'
            : null,
        intents,
        policies,
        merchantBalances,
        feeReserves,
        fees,
        sponsorship: [],
      };
    }

    return {
      appUrl: appUrl()!,
      deployment,
      urls,
      treasury,
      advanceEpoch,
      blockDestinationTransfers,
      setDestinationCallbackDebt,
      releaseAccounting,
      pauseCoordinator,
      addBaseReceipts,
      chainAt,
      buyReport: (merchantId?: Hex) =>
        processFor(
          serviceArgs('merchant-api', 'buyer', 'buyer'),
          merchantId
            ? {
                ...env,
                RESOURCE_URL: new URL(
                  `/api/v02/merchants/${merchantId}/report`,
                  appUrl()!,
                ).href,
              }
            : {
                ...env,
                RESOURCE_URL:
                  env.POOLED_MERCHANT_URL +
                  '/merchants/' +
                  deployment.merchants[0]!.merchantId +
                  '/report',
              },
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
