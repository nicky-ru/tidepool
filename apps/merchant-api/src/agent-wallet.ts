import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { baseSepolia, unichainSepolia, reactiveTestnet } from 'viem/chains';
import type { PrivateKeyAccount } from 'viem/accounts';
import {
  pooledAbis,
  derivedPooledMerchant,
  parsePooledDeployment,
  pooledTestnetDeployment,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from 'viem';

import type { AgentAction, AgentRequest } from './agent-actions.js';
type RequestedSetup = AgentRequest;
type AgentTransaction = Extract<AgentAction, { kind: 'transaction' }>;
export interface SignedStep {
  raw: Hex;
  hash: Hex;
  chainId: number;
  maximumCost: string;
}
// Public signing targets are pinned to the canonical pooledTestnetDeployment
// (pooled-testnet-003) exported by @reactive402/shared/pooled.
export function checkedDeployment(manifest: unknown, entry: string) {
  const d = parsePooledDeployment(JSON.stringify(manifest));
  if (d.release === 'local-v02-001') {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(entry).hostname))
      throw Error('Local deployment requires a loopback service');
  } else {
    const pinned = pooledTestnetDeployment;
    if (
      d.release !== pinned.release ||
      d.deploymentId !== pinned.deploymentId ||
      d.pool.poolId !== pinned.pool.poolId ||
      !isAddressEqual(d.operator, pinned.operator) ||
      !isAddressEqual(d.coordinator.address, pinned.coordinator.address) ||
      !isAddressEqual(d.coordinator.mandates, pinned.coordinator.mandates) ||
      d.routes.some((r) => {
        const expected = pinned.routes.find((p) => p.chainId === r.chainId);
        return (
          !expected ||
          !isAddressEqual(r.router, expected.router) ||
          !isAddressEqual(r.poolVault, expected.poolVault)
        );
      })
    )
      throw Error('Unrecognized public signing targets');
  }
  return d;
}
function agentNetwork(id: number, overrides: Record<string, string>) {
  const known = [baseSepolia, unichainSepolia, reactiveTestnet].find(
    (c) => c.id === id,
  );
  const localPort = new Map([
    [31337, 9545],
    [31338, 9546],
    [31339, 9547],
  ]).get(id);
  if (!known && !localPort) throw Error('Unsupported deployment chain');
  const url =
    overrides[id] ??
    known?.rpcUrls.default.http[0] ??
    'http://127.0.0.1:' + localPort;
  const chain = defineChain({
    id,
    name: known?.name ?? 'Local',
    nativeCurrency: known?.nativeCurrency ?? {
      name: 'Ether',
      symbol: 'ETH',
      decimals: 18,
    },
    rpcUrls: { default: { http: [url] } },
  });
  return { chain, transport: http(url) };
}

async function walletPolicy(
  d: PooledDeployment,
  request: AgentRequest,
  policyExpiry: bigint,
  overrides: Record<string, string>,
) {
  const [source, destination] = d.routes;
  if (!source || !destination) throw Error('Missing routes');
  const rpc = createPublicClient(agentNetwork(source.chainId, overrides));
  if ((await rpc.getChainId()) !== source.chainId)
    throw Error('Wrong vault RPC chain');
  const { merchantId } = derivedPooledMerchant(d.deploymentId, request.owner);
  const vault = await rpc.readContract({
    address: source.router,
    abi: pooledAbis.PooledRouter,
    functionName: 'merchantVault',
    args: [merchantId],
  });
  if (vault === zeroAddress) throw Error('Canonical vault unavailable');
  const coord = createPublicClient(
    agentNetwork(d.coordinator.chainId, overrides),
  );
  if ((await coord.getChainId()) !== d.coordinator.chainId)
    throw Error('Wrong policy RPC chain');
  const block = await coord.getBlock();
  const binding = {
    address: d.coordinator.mandates,
    abi: pooledAbis.TreasuryMandates,
    blockNumber: block.number,
  } as const;
  const [currentRevision, ...rules] = await Promise.all([
    coord.readContract({
      ...binding,
      functionName: 'revision',
      args: [merchantId],
    }),
    ...d.routes.map((route) =>
      coord.readContract({
        ...binding,
        functionName: 'sourceRule',
        args: [merchantId, BigInt(route.chainId)],
      }),
    ),
  ] as const);
  const rule = {
    sourceChainId: BigInt(source.chainId),
    sourceVault: vault,
    destinationChainId: BigInt(destination.chainId),
    destinationRecipient: request.owner,
    operatorRecipient: d.operator,
    poolId: d.pool.poolId,
    accumulationThreshold: BigInt(request.trigger),
    operatingFloor: BigInt(request.floor),
    grossLot: BigInt(request.lot),
    minimumNet: BigInt(request.lot) - BigInt(request.maximumFee),
    maximumFee: BigInt(request.maximumFee),
    expiresAt: policyExpiry,
  };

  return {
    currentRevision,
    rules: rules
      .filter(
        ([rev, r]) => rev === currentRevision && r.expiresAt > block.timestamp,
      )
      .map(([, r]) => r),
    merchantId,
    rule,
  };
}

export async function checkPublishedPolicy(
  d: PooledDeployment,
  request: AgentRequest,
  expiry: bigint,
  revision: bigint,
  overrides: Record<string, string>,
) {
  const { currentRevision, rules, merchantId, rule } = await walletPolicy(
    d,
    request,
    expiry,
    overrides,
  );
  const encode = (r: typeof rule) =>
    encodeFunctionData({
      abi: pooledAbis.TreasuryMandates,
      functionName: 'setPolicy',
      args: [merchantId, revision, [r]],
    });
  if (
    currentRevision !== revision ||
    rules.length !== 1 ||
    !rules[0] ||
    encode(rules[0]) !== encode(rule)
  )
    throw Error('Published mandate differs from authorized terms');
}
export async function checkAgentTransaction(
  d: PooledDeployment,
  request: RequestedSetup,
  action: AgentTransaction,
  policyExpiry: bigint,
  expectedRevision: bigint,
  overrides: Record<string, string>,
) {
  const source = d.routes.find((r) => [84532, 31337].includes(r.chainId));
  const destination = d.routes.find((r) => [1301, 31338].includes(r.chainId));
  if (!source || !destination || action.value !== '0')
    throw Error('Invalid route or native transfer');
  let target: Address, data: Hex, chainId: number;
  if (action.step === 'vault') {
    target = source.router;
    chainId = source.chainId;
    data = encodeFunctionData({
      abi: pooledAbis.PooledRouter,
      functionName: 'createMerchantVault',
    });
  } else if (action.step === 'policy') {
    const { currentRevision, rules, merchantId, rule } = await walletPolicy(
      d,
      request,
      policyExpiry,
      overrides,
    );
    if (currentRevision !== expectedRevision || rules.length)
      throw Error('Existing Sweep policy changed or would be replaced');
    target = d.coordinator.mandates;
    chainId = d.coordinator.chainId;
    data = encodeFunctionData({
      abi: pooledAbis.TreasuryMandates,
      functionName: 'setPolicy',
      args: [merchantId, expectedRevision, [rule]],
    });
  } else {
    const deposit = request.deposit;
    const route = d.routes.find((r) => r.chainId === deposit?.chainId);
    if (!deposit || !route) throw Error('Deposit outside requested terms');
    chainId = route.chainId;
    if (action.step === 'approve') {
      target = route.token;
      data = encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [route.poolVault, BigInt(deposit.amount)],
      });
    } else if (action.step === 'deposit') {
      target = route.poolVault;
      data = encodeFunctionData({
        abi: pooledAbis.PoolVault,
        functionName: 'queueDeposit',
        args: [BigInt(deposit.amount), BigInt(deposit.minimumShares)],
      });
    } else throw Error('Unknown setup action');
  }
  if (
    action.chainId !== chainId ||
    !isAddressEqual(action.to, target) ||
    action.data.toLowerCase() !== data.toLowerCase()
  )
    throw Error('Transaction outside authorized setup terms');
}

export async function signStep(
  account: PrivateKeyAccount,
  action: AgentTransaction,
  budget: bigint,
  rpcs: Record<string, string>,
) {
  const network = agentNetwork(action.chainId, rpcs);
  const publicClient = createPublicClient(network);
  if ((await publicClient.getChainId()) !== action.chainId)
    throw Error('Wrong signer RPC chain');
  const wallet = createWalletClient({ ...network, account });
  const req = await wallet.prepareTransactionRequest({
    account,
    to: action.to,
    data: action.data,
    value: 0n,
    type: 'eip1559',
  });
  const cost = req.gas * req.maxFeePerGas;
  if (cost > budget)
    throw Error(
      `Native gas budget exceeded on chain ${action.chainId}: cost ${cost} wei > budget ${budget} wei (gas=${req.gas}, maxFeePerGas=${req.maxFeePerGas})`,
    );
  const raw = await wallet.signTransaction(req);
  return {
    raw,
    hash: keccak256(raw),
    chainId: action.chainId,
    maximumCost: cost.toString(),
  };
}

export async function broadcastStep(
  signed: SignedStep,
  rpcs: Record<string, string>,
) {
  const client = createPublicClient(agentNetwork(signed.chainId, rpcs));
  if ((await client.getChainId()) !== signed.chainId)
    throw Error('Wrong broadcast RPC chain');
  const receipt = await client
    .getTransactionReceipt({ hash: signed.hash })
    .catch((e: unknown) => {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    });
  if (!receipt) {
    const pending = await client
      .getTransaction({ hash: signed.hash })
      .catch((e: unknown) => {
        if (e instanceof TransactionNotFoundError) return null;
        throw e;
      });
    if (!pending)
      await client.sendRawTransaction({ serializedTransaction: signed.raw });
  }
  const mined =
    receipt ??
    (await client.waitForTransactionReceipt({
      hash: signed.hash,
      timeout: 90000,
    }));
  if (mined.status !== 'success')
    throw Error('Journaled transaction reverted: ' + signed.hash);
}
