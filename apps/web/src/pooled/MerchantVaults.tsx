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
import { ChainTag, Notice, Observation, Receipt, SignButton } from './ui.js';
import { CopyValue } from './PaymentActivity.js';

export type MerchantVaultView = {
  chainId: number;
  binding?: Awaited<ReturnType<typeof readMerchantVault>>;
  error?: string;
  lastObservation?: NonNullable<
    Awaited<ReturnType<typeof readMerchantVault>>
  >['observation'];
};

interface MerchantVaultProps {
  deployment: PooledDeployment;
  wallet: LocalWallet;
  merchant: PooledMerchant;
  vaults: MerchantVaultView[] | undefined;
  selectedChain: number;
  mode: 'create' | 'withdraw';
  onCreate: () => void;
  refresh: () => void;
}

export function MerchantVaults(props: MerchantVaultProps) {
  const { deployment, selectedChain, mode, wallet } = props;
  return (
    <VaultAction
      key={`${deployment.deploymentId}:${wallet.identity}:${selectedChain}:${mode}`}
      {...props}
    />
  );
}

function VaultAction({
  deployment: d,
  wallet,
  merchant,
  vaults,
  selectedChain: chain,
  mode,
  onCreate,
  refresh,
}: MerchantVaultProps) {
  const account = wallet.account!;
  const [amount, setAmount] = useState<string>();
  const actionLabel =
    mode === 'create' ? 'Merchant vault creation' : 'Merchant vault withdrawal';
  const action = useAction(d, account, 'merchant-vault', refresh);
  const state = vaults?.find((item) => item.chainId === chain);
  const binding = state?.binding;
  const name = chainName(chain);

  async function create() {
    onCreate();
    await action.run(actionLabel, chain, async () => {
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

  async function withdraw(input: string) {
    await action.run(actionLabel, chain, async () => {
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
      setAmount(undefined);
      return hash;
    });
  }

  let controls;
  if (state?.error) {
    controls = (
      <Notice alert>
        Vault status unknown. {state.error}{' '}
        {state.lastObservation && <Observation value={state.lastObservation} />}{' '}
        <button type="button" className="p02-text-button" onClick={refresh}>
          Retry {name} vault read
        </button>
      </Notice>
    );
  } else if (binding === undefined) {
    controls = <Notice>Reading the {name} vault…</Notice>;
  } else if (binding === null) {
    controls =
      mode === 'withdraw' ? (
        <Notice>This wallet has no vault on {name}.</Notice>
      ) : (
        <SignButton
          wallet={wallet}
          chain={chain}
          disabled={action.busy}
          confirm={() => void create()}
        >
          Open {name} vault
        </SignButton>
      );
  } else if (mode === 'create') {
    controls = (
      <>
        <p role="status">Your {name} vault is open.</p>
        <CopyValue
          label={`${name} vault address`}
          value={binding.vault.address}
        />
        <a className="p02-button" href={`/treasury/vaults/${chain}`}>
          Configure {name} vault
        </a>
      </>
    );
  } else {
    controls = (
      <>
        <dl className="p02-summary">
          <div>
            <dt>Available to withdraw</dt>
            <dd>{usd(binding.free)}</dd>
          </div>
          <div>
            <dt>Reserved</dt>
            <dd>{usd(binding.reserved)}</dd>
          </div>
          <div>
            <dt>Receiving owner wallet on {name}</dt>
            <dd>
              <CopyValue label="withdrawal destination" value={account} />
            </dd>
          </div>
        </dl>
        {binding.free === 0n ? (
          <p>There is no available USDC to withdraw from this vault.</p>
        ) : amount === undefined ? (
          <button
            type="button"
            className="p02-secondary"
            disabled={action.busy}
            onClick={() => setAmount('')}
          >
            Withdraw free USDC
          </button>
        ) : (
          <div className="p02-form">
            <label>
              Withdrawal amount (USDC)
              <input
                inputMode="decimal"
                value={amount}
                disabled={action.busy}
                onChange={(event) => setAmount(event.target.value)}
              />
            </label>
            <SignButton
              wallet={wallet}
              chain={chain}
              disabled={action.busy || !amount}
              confirm={() => void withdraw(amount)}
            >
              Review vault withdrawal
            </SignButton>
          </div>
        )}
      </>
    );
  }
  return (
    <>
      <div className="p02-route-options p02-checkout-vault">
        <div>
          <ChainTag id={chain} />
          {controls}
        </div>
      </div>
      {(!action.tx ||
        action.busy ||
        action.error ||
        (action.tx.chain === chain && action.tx.label === actionLabel)) && (
        <Receipt action={action} />
      )}
    </>
  );
}
