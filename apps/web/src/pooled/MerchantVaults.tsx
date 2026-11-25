import { useState } from 'react';
import { parseUsdc } from '@reactive402/shared';
import type {
  PooledDeployment,
  PooledMerchant,
} from '@reactive402/shared/pooled';
import { zeroAddress } from 'viem';
import {
  chainName,
  requireRouter,
  usd,
  useAction,
  type LocalWallet,
} from './local.js';
import { readMerchantVault, requireMerchantVault } from './treasury-data.js';
import { ChainTag, Notice, Receipt, Reference, SignButton } from './ui.js';

export type MerchantVaultView = {
  chainId: number;
  binding?: Awaited<ReturnType<typeof readMerchantVault>>;
  error?: string;
};

export function MerchantVaults({
  deployment: d,
  wallet,
  merchant,
  vaults,
  refresh,
}: {
  deployment: PooledDeployment;
  wallet: LocalWallet;
  merchant: PooledMerchant;
  vaults: MerchantVaultView[] | undefined;
  refresh: () => void;
}) {
  const account = wallet.account!;
  const [withdrawal, setWithdrawal] = useState<{
    chain: number;
    amount: string;
  }>();
  const action = useAction(d, account, 'merchant-vault', refresh);

  async function create(chain: number) {
    await action.run('Merchant vault creation', chain, async () => {
      const { rpc, router } = await requireRouter(d, chain);
      const existing = await rpc.readContract({
        ...router,
        functionName: 'merchantVault',
        args: [merchant.merchantId],
      });
      if (existing !== zeroAddress)
        throw new Error('This wallet already has a vault on this chain.');
      const { request } = await rpc.simulateContract({
        ...router,
        functionName: 'createMerchantVault',
        account,
      });
      return action.send(
        wallet,
        chain,
        account,
        request,
        'Create a canonical USDC vault owned by this wallet.',
      );
    });
  }

  async function withdraw(chain: number, input: string) {
    await action.run('Merchant vault withdrawal', chain, async () => {
      const amount = parseUsdc(input);
      const { rpc, vault, free } = await requireMerchantVault(
        d,
        merchant,
        account,
        chain,
      );
      if (amount <= 0n || amount > free)
        throw new Error(
          'Enter a positive amount within the vault’s free USDC.',
        );
      const { request } = await rpc.simulateContract({
        ...vault,
        functionName: 'withdraw',
        args: [account, amount],
        account,
      });
      const hash = await action.send(
        wallet,
        chain,
        account,
        request,
        `Withdraw ${usd(amount)} from this vault to the connected wallet.`,
      );
      setWithdrawal(undefined);
      return hash;
    });
  }

  return (
    <>
      <div className="p02-route-options">
        {d.routes.map(({ chainId }) => {
          const state = vaults?.find((item) => item.chainId === chainId);
          return (
            <div key={chainId}>
              <ChainTag id={chainId} />
              {state?.error ? (
                <Notice alert>{state.error}</Notice>
              ) : state?.binding === null ? (
                <SignButton
                  wallet={wallet}
                  chain={chainId}
                  disabled={action.busy}
                  confirm={() => void create(chainId)}
                >
                  Open {chainName(chainId)} vault
                </SignButton>
              ) : state?.binding ? (
                <>
                  <Reference value={state.binding.vault.address} />
                  {withdrawal?.chain === chainId ? (
                    <div className="p02-form">
                      <label>
                        Withdrawal amount (USDC)
                        <input
                          inputMode="decimal"
                          value={withdrawal.amount}
                          disabled={action.busy}
                          onChange={(event) =>
                            setWithdrawal({
                              chain: chainId,
                              amount: event.target.value,
                            })
                          }
                        />
                      </label>
                      <SignButton
                        wallet={wallet}
                        chain={chainId}
                        disabled={action.busy || !withdrawal.amount}
                        confirm={() =>
                          void withdraw(chainId, withdrawal.amount)
                        }
                      >
                        Review vault withdrawal
                      </SignButton>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="p02-secondary"
                      disabled={action.busy || !state.binding.free}
                      onClick={() =>
                        setWithdrawal({ chain: chainId, amount: '' })
                      }
                    >
                      Withdraw free USDC
                    </button>
                  )}
                </>
              ) : (
                <span>Reading vault…</span>
              )}
            </div>
          );
        })}
      </div>
      <Receipt action={action} />
    </>
  );
}
