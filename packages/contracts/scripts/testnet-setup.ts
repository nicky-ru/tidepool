import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { MultiProcessMutex } from '@nomicfoundation/hardhat-utils/synchronization';
import type { HardhatRuntimeEnvironment } from 'hardhat/types/hre';
import {
  type Address,
  type Hex,
  createPublicClient,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddress,
  isHash,
  parseAbi,
  parseEther,
  zeroAddress,
} from 'viem';
import reference from '../../../docs/network-reference.json' with { type: 'json' };
import { testnetNetworks, testnetRpc } from './testnet-networks.js';

const walletRoles = [
  'Operator',
  'Merchant',
  'Maker',
  'Buyer',
  'FacilitatorSponsor',
] as const;
type WalletRole = (typeof walletRoles)[number];
type FundedRole = Exclude<WalletRole, 'Buyer'>;
type Wallets = Record<WalletRole, Address>;
type Chain = keyof typeof testnetNetworks;
type Options = {
  funder: string;
  createWallets: boolean;
  passwordOnly: boolean;
  broadcast: boolean;
};
const gasTargets: Record<Chain, Partial<Record<FundedRole, string>>> = {
  lasna: { Operator: '1.50', Merchant: '0.10' },
  ethereumSepolia: {
    Operator: '0.01',
    Merchant: '0.005',
    Maker: '0.005',
    FacilitatorSponsor: '0.005',
  },
  baseSepolia: {
    Operator: '0.0012',
    Merchant: '0.0004',
    Maker: '0.0004',
    FacilitatorSponsor: '0.0004',
  },
  unichainSepolia: {
    Operator: '0.0012',
    Merchant: '0.0004',
    Maker: '0.0004',
    FacilitatorSponsor: '0.0004',
  },
};
const usdcTargets = [
  { chain: 'unichainSepolia', role: 'Merchant', minimum: 9_990_000n },
  { chain: 'baseSepolia', role: 'Maker', minimum: 9_950_000n },
  { chain: 'unichainSepolia', role: 'Buyer', minimum: 10_000n },
] as const;
const balanceAbi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
]);

function cast(args: string[], rpc?: string): string {
  const result = spawnSync('cast', args, {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
    env: rpc === undefined ? process.env : { ...process.env, ETH_RPC_URL: rpc },
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `cast ${args.slice(0, 2).join(' ')} failed. Check its output before retrying.`,
      {
        cause: result.error,
      },
    );
  return result.stdout.trim();
}

function walletAddress(alias: string): Address {
  const result = cast(['wallet', 'address', '--account', alias]);
  if (!isAddress(result) || result.toLowerCase() === zeroAddress)
    throw new Error(`Could not read the public address of ${alias}`);
  return getAddress(result);
}

function resolveWallets(options: Options): Wallets {
  const listed = JSON.parse(cast(['wallet', 'list', '--json'])) as {
    success?: boolean;
    data?: { address: string; source: string }[];
  };
  if (!listed.success || !Array.isArray(listed.data))
    throw new Error('Could not read local Foundry keystore aliases');
  const aliases = new Set(
    listed.data
      .filter(({ source }) => source === 'Local')
      .map(({ address }) => address),
  );
  if (!aliases.has(options.funder))
    throw new Error(
      `Funding alias ${options.funder} is missing from the local Foundry keystore`,
    );
  const missing = walletRoles.filter((role) => !aliases.has(role));
  if (missing.length && !options.createWallets)
    throw new Error(
      `Missing wallets: ${missing.join(', ')}. Re-run with --create-wallets.`,
    );
  const flags =
    process.platform === 'darwin' && !options.passwordOnly
      ? ['--touch-id']
      : [];
  for (const role of missing) {
    console.log(`Creating encrypted Foundry wallet ${role}`);
    cast(['wallet', 'new', ...flags, role]);
  }
  return Object.fromEntries(
    walletRoles.map((role) => [role, walletAddress(role)]),
  ) as Wallets;
}

async function verifyUsdc(
  wallets: Wallets,
  clients: Record<Chain, ReturnType<typeof createPublicClient>>,
) {
  for (const { chain, role, minimum } of usdcTargets) {
    const { chainId } = testnetNetworks[chain];
    const record = reference.chains.find((entry) => entry.chainId === chainId);
    if (record === undefined)
      throw new Error(`Missing USDC network reference for ${chain}`);
    const account = wallets[role];
    const balance = await clients[chain].readContract({
      address: getAddress(record.token),
      abi: balanceAbi,
      functionName: 'balanceOf',
      args: [account],
    });
    console.log(`${record.name}: ${role} has ${formatUnits(balance, 6)} USDC`);
    if (balance < minimum)
      console.log(
        `Claim USDC for ${account} on ${record.name} at https://faucet.circle.com/`,
      );
  }
}

function receiptHash(output: string): Hex {
  const payload = JSON.parse(output) as {
    transactionHash?: string;
    data?: { transactionHash?: string; transaction_hash?: string };
  };
  const hash =
    payload.transactionHash ??
    payload.data?.transactionHash ??
    payload.data?.transaction_hash;
  if (!hash || !isHash(hash))
    throw new Error(
      'Cast did not return a funding transaction hash. Check the funding account before retrying.',
    );
  return hash;
}

export default async function setupTestnet(
  options: Options,
  hre: HardhatRuntimeEnvironment,
) {
  if (!options.createWallets && !options.broadcast) return prepare(options);
  const lock = new MultiProcessMutex(
    join(hre.config.paths.ignition, 'deployments', '.testnet-deploy'),
  );
  await lock.use(() => prepare(options));
}

async function prepare(options: Options) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(options.funder))
    throw new Error('Supply an existing local Foundry alias with --funder');
  const networks = Object.entries(testnetNetworks).map(([name, network]) => ({
    name: name as Chain,
    ...network,
    rpc: testnetRpc(network.rpcEnv),
  }));
  const clients = Object.fromEntries(
    networks.map(({ name, rpc }) => [
      name,
      createPublicClient({ transport: http(rpc, { retryCount: 0 }) }),
    ]),
  ) as Record<Chain, ReturnType<typeof createPublicClient>>;
  for (const { name, chainId } of networks) {
    const actual = await clients[name].getChainId();
    if (actual !== chainId)
      throw new Error(`${name}: expected chain ${chainId}, got ${actual}`);
  }

  const wallets = resolveWallets(options);
  const source = walletAddress(options.funder);
  if (
    new Set([...Object.values(wallets), source]).size !==
    walletRoles.length + 1
  )
    throw new Error(
      'The funding account and all role wallets must be distinct',
    );
  console.log(
    `export OPERATOR=${wallets.Operator} MERCHANT=${wallets.Merchant} MAKER=${wallets.Maker} BUYER=${wallets.Buyer} SPONSOR=${wallets.FacilitatorSponsor}`,
  );
  await verifyUsdc(wallets, clients);

  for (const { name, chainId, rpc } of networks) {
    const client = clients[name];
    const balance = await client.getBalance({ address: source });
    const symbol = name === 'lasna' ? 'lREACT' : 'ETH';
    console.log(
      `${name} (${chainId}): ${options.funder} has ${formatEther(balance)} ${symbol}`,
    );
    const payments = [];
    for (const [key, amount] of Object.entries(gasTargets[name])) {
      const role = key as FundedRole;
      const to = wallets[role];
      const current = await client.getBalance({ address: to });
      const target = parseEther(amount);
      const value = current < target ? target - current : 0n;
      console.log(
        `  ${role}: ${formatEther(current)} ${symbol}, top-up ${formatEther(value)}`,
      );
      if (value > 0n) payments.push({ to, target });
    }
    if (!options.broadcast || payments.length === 0) continue;

    const latestNonce = await client.getTransactionCount({
      address: source,
      blockTag: 'latest',
    });
    const pendingNonce = await client.getTransactionCount({
      address: source,
      blockTag: 'pending',
    });
    if (latestNonce !== pendingNonce)
      throw new Error(
        `${name}: funding account has pending transactions. Confirm them before retrying.`,
      );
    for (const { to, target } of payments) {
      const current = await client.getBalance({ address: to });
      if (current >= target) continue;
      const value = target - current;
      const remaining = await client.getBalance({ address: source });
      if (remaining <= value)
        throw new Error(
          `${name}: insufficient ${symbol} for ${to} and transaction gas`,
        );
      const hash = receiptHash(
        cast(
          [
            'send',
            to,
            '--value',
            value.toString(),
            '--chain',
            chainId.toString(),
            '--account',
            options.funder,
            '--json',
          ],
          rpc,
        ),
      );
      const receipt = await client.getTransactionReceipt({ hash });
      if (
        receipt.status !== 'success' ||
        receipt.from.toLowerCase() !== source.toLowerCase() ||
        receipt.to?.toLowerCase() !== to.toLowerCase()
      )
        throw new Error(
          `${name}: funding receipt did not confirm the expected transfer (${hash})`,
        );
      console.log(`  Confirmed ${hash}`);
    }
  }
}
