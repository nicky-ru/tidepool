import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, test } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import {
  domainSeparator,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  toHex,
  zeroAddress,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  derivedPooledMerchant,
  merchantEndpointMessage,
  pooledAbis,
  PooledAcceptance,
  type PooledDeployment,
} from '@reactive402/shared/pooled';
import { FileEndpointStore } from './pooled-endpoints.js';
import {
  AgentActions,
  parseAgentRequest,
  type AgentRequest,
} from './agent-actions.js';
import {
  agentPreferenceMessage,
  publishAgentPreference,
  readAgentPreference,
} from './agent-preferences.js';
import type { SourceRule } from './pooled-policy.js';

const address = (n: number) => toHex(n, { size: 20 });
const hash = (n: number) => toHex(n, { size: 32 });
const wallet = privateKeyToAccount(hash(14));
const deployment: PooledDeployment = {
  release: 'local-v02-001',
  protocolVersion: '0.2',
  deploymentId: hash(5),
  operator: address(8),
  coordinator: {
    chainId: 31339,
    address: address(9),
    mandates: address(10),
    system: address(7),
    startBlock: '0',
  },
  pool: { poolId: hash(12), shareRegister: address(13) },
  merchants: [],
  providers: [],
  correctiveParticipant: { participantId: hash(20), owner: address(21) },
  routes: [31337, 31338].map((chainId, i) => ({
    chainId,
    startBlock: '0',
    token: address(1 + i),
    router: address(3 + i),
    decimals: 6,
    poolVault: address(5 + i),
    callbackProxy: address(30 + i),
    correctiveVault: address(40 + i),
    merchantVaults: [],
  })),
};
const base = deployment.routes[0]!,
  uni = deployment.routes[1]!;
const merchant = derivedPooledMerchant(deployment.deploymentId, wallet.address);
const request: AgentRequest = {
  owner: wallet.address,
  floor: '5',
  trigger: '100',
  lot: '100',
  maximumFee: '5',
  validityHours: 24,
};
const now = BigInt(Math.floor(Date.now() / 1000));
const vault = address(31);
const rule: SourceRule = {
  poolId: deployment.pool.poolId,
  sourceChainId: BigInt(base.chainId),
  sourceVault: vault,
  destinationChainId: BigInt(uni.chainId),
  destinationRecipient: wallet.address,
  operatorRecipient: deployment.operator,
  accumulationThreshold: 100n,
  operatingFloor: 5n,
  grossLot: 100n,
  minimumNet: 95n,
  maximumFee: 5n,
  expiresAt: now + 8000n,
};
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'r402-agent-test-'));
  dirs.push(dir);
  const state = {
    revision: 1n,
    source: rule,
    other: { ...rule, expiresAt: 0n },
    canonical: vault,
    sender: wallet.address,
    calldata: '0x' as Hex,
    allowance: 0n,
    logs: [] as object[],
    height: 14n,
    blockHash: hash(9),
    txBlockHash: hash(9),
  };
  const clients = new Map(
    [base.chainId, uni.chainId, 31339].map((chainId) => {
      const route = deployment.routes.find((r) => r.chainId === chainId);
      const client = {
        getBlock: async () => ({
          number: 13n,
          timestamp: now,
          hash: state.blockHash,
        }),
        getChainId: async () => chainId,
        getCode: async () => undefined,
        getBalance: async () => 10n ** 18n,
        getGasPrice: async () => 1n,
        getTransaction: async () => ({
          from: state.sender,
          to: base.poolVault,
          input: state.calldata,
          value: 0n,
          blockHash: state.txBlockHash,
        }),
        getTransactionReceipt: async () => ({
          status: 'success',
          blockHash: state.txBlockHash,
          blockNumber: state.height,
          logs: state.logs,
        }),
        readContract: async ({
          functionName,
          args,
        }: {
          functionName: string;
          args?: readonly unknown[];
        }) => {
          switch (functionName) {
            case 'deploymentId':
              return deployment.deploymentId;
            case 'operator':
              return deployment.operator;
            case 'mandates':
              return deployment.coordinator.mandates;
            case 'coordinator':
              return deployment.coordinator.address;
            case 'coordinatorChainId':
              return 31339n;
            case 'poolVault':
              return route!.poolVault;
            case 'token':
              return route!.token;
            case 'router':
              return route!.router;
            case 'merchantVault':
              return state.canonical;
            case 'owner':
              return wallet.address;
            case 'canonicalMerchant':
              return merchant.merchantId;
            case 'balanceOf':
              return 10n ** 18n;
            case 'allowance':
              return state.allowance;
            case 'name':
              return 'USD Coin';
            case 'decimals':
              return 6;
            case 'DOMAIN_SEPARATOR':
              return domainSeparator({
                domain: {
                  name: 'USD Coin',
                  version: '2',
                  chainId,
                  verifyingContract: route!.token,
                },
              });
            case 'revision':
              return state.revision;
            case 'sourceRule':
              return [
                state.revision,
                args?.[1] === BigInt(base.chainId) ? state.source : state.other,
              ];
            default:
              throw Error('Unexpected read ' + functionName);
          }
        },
      };
      return [chainId, client as unknown as PublicClient] as const;
    }),
  );
  return {
    state,
    clients,
    actions: new AgentActions(deployment, clients, dir),
    dir,
  };
}

test('accepts bounded integers and refuses extra authority and invalid LP minima', () => {
  for (const unsafe of [
    { lot: '0' },
    { lot: '1.0' },
    { trigger: '9' },
    { maximumFee: '100' },
    { owner: zeroAddress },
    { recipient: address(80) },
    { validityHours: 73 },
    { floor: (2n ** 256n - 1n).toString() },
    { deposit: { chainId: 1, amount: '100', minimumShares: '1' } },
    { deposit: { chainId: base.chainId, amount: '1', minimumShares: '0' } },
  ]) {
    expect(() =>
      parseAgentRequest({ ...request, ...unsafe }, [base.chainId, uni.chainId]),
    ).toThrow();
  }
});

test('adopts an existing matching mandate without rewriting it and detects new or reverse active rules', async () => {
  const { actions, state } = await fixture();
  const plan = await actions.prepare(request);
  expect(plan.policyRevision).toBe('1');
  expect(plan.expiresAt).toBe(rule.expiresAt.toString());
  expect(await actions.next(plan)).toMatchObject({ step: 'preferences' });
  state.revision = 2n;
  await expect(actions.next(plan)).rejects.toThrow('changed after preview');
  state.other = rule;
  await expect(actions.prepare(request)).rejects.toThrow('conflicts');
  state.other = { ...rule, expiresAt: 0n };
  state.source = { ...rule, destinationRecipient: address(41) };
  await expect(actions.prepare(request)).rejects.toThrow('conflicts');
});

test('standalone preferences reject a different signer and cannot authorize a later policy revision', async () => {
  const { actions, dir } = await fixture();
  const plan = await actions.prepare(request);
  const action = await actions.next(plan);
  if (action.kind !== 'signature') throw Error('Expected signature');
  const wrong = await privateKeyToAccount(hash(15)).signMessage({
    message: action.message,
  });
  await expect(
    actions.confirm(plan, action, { signature: wrong }),
  ).rejects.toThrow('Invalid agent preference');
  const signature = await wallet.signMessage({ message: action.message });
  const confirmed = await actions.confirm(plan, action, { signature });
  expect(confirmed.preferencesPublished).toBe(true);
  expect(await actions.next(confirmed)).toEqual({ kind: 'complete' });
  expect(await readAgentPreference(dir, deployment, merchant, 1n, now)).toEqual(
    {
      policyRevision: '1',
      destinationsInPreferenceOrder: [uni.chainId],
      allowRetainLocally: false,
    },
  );
  expect(
    await readAgentPreference(dir, deployment, merchant, 2n, now),
  ).toBeNull();
  expect(
    await readAgentPreference(dir, deployment, merchant, 1n, rule.expiresAt),
  ).toBeNull();
  const pref = {
    ...merchant,
    deploymentId: deployment.deploymentId,
    policyRevision: '1',
    destinationChainId: base.chainId,
    expiresAt: plan.expiresAt,
  };
  expect(agentPreferenceMessage(pref)).not.toEqual(action.message);
  await expect(publishAgentPreference(dir, pref, signature)).rejects.toThrow();
});

test('LP proof requires current canonical receipt, exact calldata, owner, and queue event from the pool', async () => {
  const { actions, state } = await fixture();
  const lp = { chainId: base.chainId, amount: '250', minimumShares: '190' };
  const plan = {
    ...(await actions.prepare({ ...request, deposit: lp })),
    preferencesPublished: true,
  };
  expect(await actions.next(plan)).toMatchObject({
    step: 'approve',
    to: base.token,
  });
  state.allowance = 250n;
  const action = await actions.next(plan);
  if (action.kind !== 'transaction') throw Error('Expected deposit');
  const id = hash(93);
  const args = {
    id,
    maker: wallet.address,
    amount: 250n,
    minimum: 190n,
    sequence: 1n,
  };
  const log = {
    address: base.poolVault,
    topics: encodeEventTopics({
      abi: pooledAbis.PoolVault,
      eventName: 'DepositQueued',
      args: { id, maker: wallet.address },
    }),
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
      [args.amount, args.minimum, args.sequence],
    ),
  };
  const proof = { hash: hash(92) };
  state.logs = [log];
  state.calldata = encodeFunctionData({
    abi: pooledAbis.PoolVault,
    functionName: 'queueDeposit',
    args: [250n, 189n],
  });
  await expect(actions.confirm(plan, action, proof)).rejects.toThrow(
    'prepared action',
  );
  state.calldata = action.data;
  state.height = 13n;
  await expect(actions.confirm(plan, action, proof)).rejects.toThrow(
    'prepared action',
  );
  state.height = 14n;
  state.sender = address(16);
  await expect(actions.confirm(plan, action, proof)).rejects.toThrow(
    'prepared action',
  );
  state.sender = wallet.address;
  state.txBlockHash = hash(11);
  await expect(actions.confirm(plan, action, proof)).rejects.toThrow(
    'not canonical',
  );
  state.txBlockHash = state.blockHash;
  state.logs = [{ ...log, address: uni.poolVault }];
  await expect(actions.confirm(plan, action, proof)).rejects.toThrow(
    'queue evidence',
  );
  state.logs = [log];
  const accepted = await actions.confirm(plan, action, proof);
  expect(accepted.depositId).toBe(id);
  expect(accepted.receipts.deposit).toBe(proof.hash);
  expect(await actions.next(accepted)).toEqual({ kind: 'complete' });
});

test('reuses a canonical vault created after preview and preserves the reviewed mandate revision', async () => {
  const { actions, state } = await fixture();
  state.source = { ...rule, expiresAt: 0n };
  state.canonical = zeroAddress;
  const plan = await actions.prepare(request);
  expect(await actions.next(plan)).toMatchObject({ step: 'vault' });
  state.canonical = vault;
  const next = await actions.next(plan);
  expect(next).toMatchObject({
    step: 'policy',
    chainId: deployment.coordinator.chainId,
    to: deployment.coordinator.mandates,
    data: encodeFunctionData({
      abi: pooledAbis.TreasuryMandates,
      functionName: 'setPolicy',
      args: [
        merchant.merchantId,
        1n,
        [{ ...rule, expiresAt: BigInt(plan.expiresAt) }],
      ],
    }),
  });
});

test('auto-publishes signed MerchantEndpoint after preferences and detects revision conflicts', async () => {
  const { clients, dir } = await fixture();
  const endpointStore = new FileEndpointStore(dir);
  const acceptance = new PooledAcceptance(
    deployment,
    clients,
    async (merchantId) => {
      const record = await endpointStore.load(merchantId);
      if (!record)
        throw Object.assign(new Error('Endpoint not found'), {
          code: 'ENOENT',
        });
      return record;
    },
    () => undefined,
  );
  const actions = new AgentActions(
    deployment,
    clients,
    dir,
    endpointStore,
    acceptance,
  );
  const plan = await actions.prepare(request);
  expect(plan.endpointPublished).toBe(false);
  expect(plan.endpointRevision).toBe('1');
  expect(plan.endpointAcceptedChainIds).toEqual([base.chainId]);

  const prefAction = await actions.next(plan);
  if (prefAction.kind !== 'signature' || prefAction.step !== 'preferences')
    throw Error('Expected preferences signature');
  const prefSig = await wallet.signMessage({ message: prefAction.message });
  const afterPref = await actions.confirm(plan, prefAction, {
    signature: prefSig,
  });

  const endpointAction = await actions.next(afterPref);
  expect(endpointAction).toEqual({
    kind: 'signature',
    step: 'endpoint',
    message: merchantEndpointMessage({
      deploymentId: deployment.deploymentId,
      merchantId: merchant.merchantId,
      endpointId: 'report',
      owner: wallet.address,
      revision: '1',
      issuedAt: plan.endpointIssuedAt!,
      expiresAt: plan.expiresAt,
      acceptedChainIds: [base.chainId],
      treasury: {
        policyRevision: '1',
        destinationsInPreferenceOrder: [uni.chainId],
        allowRetainLocally: false,
      },
    }),
  });
  if (endpointAction.kind !== 'signature')
    throw Error('Expected endpoint signature');

  const wrongSig = await privateKeyToAccount(hash(15)).signMessage({
    message: endpointAction.message,
  });
  await expect(
    actions.confirm(afterPref, endpointAction, { signature: wrongSig }),
  ).rejects.toThrow('authorization');

  const endpointSig = await wallet.signMessage({
    message: endpointAction.message,
  });
  const afterEndpoint = await actions.confirm(afterPref, endpointAction, {
    signature: endpointSig,
  });
  expect(afterEndpoint.endpointPublished).toBe(true);
  expect(await actions.next(afterEndpoint)).toEqual({ kind: 'complete' });

  const stored = await endpointStore.load(merchant.merchantId);
  expect(stored?.signature).toBe(endpointSig);
  expect(stored?.document.treasury).toEqual({
    policyRevision: '1',
    destinationsInPreferenceOrder: [uni.chainId],
    allowRetainLocally: false,
  });

  const resumed = await actions.prepare(request);
  expect(resumed.endpointPublished).toBe(true);
  expect(await actions.next(resumed)).toEqual({ kind: 'complete' });

  // Bumping policyRevision without matching endpoint bumps revision to 2 and preserves chains.
  await endpointStore.save(merchant.merchantId, {
    document: {
      ...stored!.document,
      revision: '2',
      acceptedChainIds: [uni.chainId],
      treasury: {
        policyRevision: '0',
        destinationsInPreferenceOrder: [uni.chainId],
        allowRetainLocally: false,
      },
    },
    signature: endpointSig,
  });
  const bumped = await actions.prepare(request);
  expect(bumped.endpointPublished).toBe(false);
  expect(bumped.endpointRevision).toBe('3');
  expect(bumped.endpointAcceptedChainIds).toEqual([uni.chainId, base.chainId]);

  // Conflict at revision 1 returns 409 endpoint_revision_conflict.
  await expect(
    actions.confirm(afterPref, endpointAction, { signature: endpointSig }),
  ).rejects.toMatchObject({
    status: 409,
    message: 'endpoint_revision_conflict',
  });
  endpointStore.close();
});

test('previewAgentFunding uses EIP-1559 maxFeePerGas with 25% headroom and 1.2M policy gas', async () => {
  const { actions, clients, state } = await fixture();
  state.source = { ...rule, expiresAt: 0n };
  state.canonical = zeroAddress;
  const lasna = clients.get(deployment.coordinator.chainId)!;
  (
    lasna as unknown as {
      estimateFeesPerGas: () => Promise<{ maxFeePerGas: bigint }>;
    }
  ).estimateFeesPerGas = async () => ({ maxFeePerGas: 100n });
  const plan = await actions.prepare(request);
  const lasnaFunding = plan.funding?.chains.find(
    (c) => c.chainId === deployment.coordinator.chainId,
  );
  // 1_200_000n * 100n * 125n / 100n = 150_000_000n
  expect(lasnaFunding?.steps).toEqual(['policy']);
  expect(lasnaFunding?.estimatedExecutionFeeWei).toBe('150000000');
});

test('v0.2 supports bidirectional 1301 -> 84532 and smart-contract destinationRecipient while preserving omitted keys', async () => {
  const omitted = parseAgentRequest(request, [base.chainId, uni.chainId]);
  expect('sourceChainId' in omitted).toBe(false);
  expect('destinationChainId' in omitted).toBe(false);
  expect('destinationRecipient' in omitted).toBe(false);

  expect(() =>
    parseAgentRequest(
      {
        ...request,
        sourceChainId: uni.chainId,
        destinationChainId: uni.chainId,
      },
      [base.chainId, uni.chainId],
    ),
  ).toThrow('Invalid Sweep corridor');
  expect(() =>
    parseAgentRequest({ ...request, destinationRecipient: zeroAddress }, [
      base.chainId,
      uni.chainId,
    ]),
  ).toThrow('Invalid destination recipient');

  const contractRecipient = address(99);
  const reverseRequest: AgentRequest = {
    ...request,
    sourceChainId: uni.chainId,
    destinationChainId: base.chainId,
    destinationRecipient: contractRecipient,
  };
  const parsed = parseAgentRequest(reverseRequest, [base.chainId, uni.chainId]);
  expect(parsed.destinationRecipient).toBe(contractRecipient);

  const dir = await mkdtemp(join(tmpdir(), 'r402-agent-rev-'));
  dirs.push(dir);
  const getCodeAddresses: string[] = [];
  const uniVault = address(32);
  const revClients = new Map(
    [base.chainId, uni.chainId, 31339].map((chainId) => {
      const route = deployment.routes.find((r) => r.chainId === chainId);
      const client = {
        getBlock: async () => ({ number: 13n, timestamp: now, hash: hash(9) }),
        getChainId: async () => chainId,
        getCode: async ({ address: addr }: { address: string }) => {
          getCodeAddresses.push(addr.toLowerCase());
          if (addr.toLowerCase() === contractRecipient.toLowerCase()) {
            return '0x60806040';
          }
          return undefined;
        },
        getBalance: async () => 10n ** 18n,
        getGasPrice: async () => 1n,
        readContract: async ({ functionName }: { functionName: string }) => {
          switch (functionName) {
            case 'deploymentId':
              return deployment.deploymentId;
            case 'operator':
              return deployment.operator;
            case 'mandates':
              return deployment.coordinator.mandates;
            case 'coordinator':
              return deployment.coordinator.address;
            case 'coordinatorChainId':
              return 31339n;
            case 'poolVault':
              return route!.poolVault;
            case 'token':
              return route!.token;
            case 'router':
              return route!.router;
            case 'merchantVault':
              return zeroAddress;
            case 'balanceOf':
              return 10n ** 18n;
            case 'revision':
              return 0n;
            case 'sourceRule':
              return [0n, { ...rule, expiresAt: 0n }];
            default:
              throw Error('Unexpected read ' + functionName);
          }
        },
      };
      return [chainId, client as unknown as PublicClient];
    }),
  );

  const actions = new AgentActions(deployment, revClients, dir);
  const plan = await actions.prepare(reverseRequest);
  expect(plan.sourceChainId).toBe(uni.chainId);
  expect(plan.destinationChainId).toBe(base.chainId);
  expect(getCodeAddresses).not.toContain(contractRecipient.toLowerCase());

  // v0.2 setup fee stays on Base (routes[0]) even when sourceChainId is Unichain (routes[1]).
  const baseFunding = plan.funding?.chains.find(
    (c) => c.chainId === base.chainId,
  );
  const uniFunding = plan.funding?.chains.find(
    (c) => c.chainId === uni.chainId,
  );
  expect(baseFunding?.setupFeeAtomic).toBe('10000');
  expect(uniFunding?.setupFeeAtomic).toBe('0');

  const vaultStep = await actions.next(plan);
  expect(vaultStep).toEqual({
    kind: 'transaction',
    step: 'vault',
    chainId: uni.chainId,
    to: uni.router,
    data: encodeFunctionData({
      abi: pooledAbis.PooledRouter,
      functionName: 'createMerchantVault',
    }),
    value: '0',
  });

  const policyStep = await actions.next({ ...plan, sourceVault: uniVault });
  expect(policyStep).toEqual({
    kind: 'transaction',
    step: 'policy',
    chainId: 31339,
    to: deployment.coordinator.mandates,
    data: encodeFunctionData({
      abi: pooledAbis.TreasuryMandates,
      functionName: 'setPolicy',
      args: [
        merchant.merchantId,
        0n,
        [
          {
            ...rule,
            sourceChainId: BigInt(uni.chainId),
            sourceVault: uniVault,
            destinationChainId: BigInt(base.chainId),
            destinationRecipient: contractRecipient,
            expiresAt: BigInt(plan.expiresAt),
          },
        ],
      ],
    }),
    value: '0',
  });

  // Preferences validation allows destinationChainId = routes[0] (reverse corridor).
  const pref = {
    deploymentId: deployment.deploymentId,
    merchantId: merchant.merchantId,
    owner: wallet.address,
    policyRevision: '1',
    destinationChainId: base.chainId,
    expiresAt: (now + 3600n).toString(),
  };
  const prefSig = await wallet.signMessage({
    message: agentPreferenceMessage(pref),
  });
  await publishAgentPreference(dir, pref, prefSig);
  const validated = await readAgentPreference(
    dir,
    deployment,
    merchant,
    1n,
    now,
  );
  expect(validated?.destinationsInPreferenceOrder).toEqual([base.chainId]);
});
