import { erc20Abi, type PublicClient } from 'viem';
import type { PooledDeployment } from '@reactive402/shared/pooled';
import { AgentActionError, type AgentPlan } from './agent-actions.js';

// Measured gas used by the corresponding transactions in pooled-testnet-002-fees.csv,
// with Lasna policy raised to cover v0.3 SweepAutomator enrollment and reconciliation hooks.
const measuredGas = {
  vault: 700992n,
  policy: 1_200_000n,
  approve: 55437n,
  deposit: 324272n,
};

export async function previewAgentFunding(
  deployment: PooledDeployment,
  clients: ReadonlyMap<number, PublicClient>,
  plan: Pick<
    AgentPlan,
    'request' | 'sourceChainId' | 'sourceVault' | 'policyRevision'
  >,
) {
  const { owner, deposit } = plan.request;
  const costs = await Promise.all(
    [
      ...deployment.routes.map((route) => route.chainId),
      deployment.coordinator.chainId,
    ].map(async (chainId) => {
      const rpc = clients.get(chainId)!;
      const route = deployment.routes.find((r) => r.chainId === chainId);
      const lp = deposit?.chainId === chainId ? deposit : undefined;
      const fee = chainId === deployment.routes[0]!.chainId ? 10000n : 0n;
      const principal = BigInt(lp?.amount ?? 0);
      const usdc = fee + principal;
      const steps: (keyof typeof measuredGas)[] = [];
      if (!plan.sourceVault && chainId === plan.sourceChainId)
        steps.push('vault');
      if (!plan.policyRevision && chainId === deployment.coordinator.chainId)
        steps.push('policy');
      if (route && usdc) {
        const token = { address: route.token, abi: erc20Abi };
        const balance = await rpc.readContract({
          ...token,
          functionName: 'balanceOf',
          args: [owner],
        });
        if (balance < usdc)
          throw new AgentActionError(
            409,
            'Insufficient USDC on chain ' +
              chainId +
              ' for the setup fee and requested deposit',
          );
        if (lp) {
          const allowance = await rpc.readContract({
            ...token,
            functionName: 'allowance',
            args: [owner, route.poolVault],
          });
          if (allowance < principal) steps.push('approve');
          steps.push('deposit');
        }
      }
      const [price, balance] = await Promise.all([
        Promise.resolve()
          .then(() =>
            rpc.estimateFeesPerGas({ type: 'eip1559', chain: rpc.chain }),
          )
          .then((fees) => fees.maxFeePerGas ?? rpc.getGasPrice())
          .catch(() => rpc.getGasPrice()),
        rpc.getBalance({ address: owner }),
      ]);
      const baseEstimate = steps.reduce(
        (sum, step) => sum + measuredGas[step] * price,
        0n,
      );
      const estimate = (baseEstimate * 125n) / 100n;
      if (steps.length && balance === 0n)
        throw new AgentActionError(
          409,
          'Wallet needs native gas on chain ' + chainId,
        );
      return {
        chainId,
        steps,
        setupFeeAtomic: fee.toString(),
        lpPrincipalAtomic: principal.toString(),
        nativeBalanceWei: balance.toString(),
        estimatedExecutionFeeWei: estimate.toString(),
        belowEstimatedGas: balance < estimate,
      };
    }),
  );
  return {
    basis:
      'Measured setup gas at current gas prices. Additional rollup fees can apply.',
    chains: costs,
  };
}
