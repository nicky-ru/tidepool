import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createWalletClient,
  custom,
  isAddress,
  isAddressEqual,
  numberToHex,
  type Address,
  type Chain,
  type EIP1193Provider,
  type WalletClient,
} from 'viem';
import type { TreasuryAdapter } from '@reactive402/shared';
import { Dashboard, type DashboardProps } from './App.js';

type BrowserWallet = Pick<EIP1193Provider, 'request'> &
  Partial<Pick<EIP1193Provider, 'on' | 'removeListener'>>;

const injectedWallet = () =>
  (window as Window & { ethereum?: BrowserWallet }).ethereum;

function unknownNetwork(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const providerError = error as {
    code?: number;
    data?: { originalError?: { code?: number } };
  };
  return (
    providerError.code === 4902 ||
    providerError.data?.originalError?.code === 4902
  );
}

export function InjectedDashboard({
  networks,
  createAdapter,
  environmentLabel,
  headerTools,
  facilitatorUrl,
  paymentMetadata,
}: {
  networks: ReadonlyMap<number, Chain>;
  createAdapter: (
    wallet: (chainId: number, account: Address) => Promise<WalletClient>,
    walletAccount: () => Address | undefined,
  ) => TreasuryAdapter;
  environmentLabel: string;
  headerTools?: ReactNode;
  facilitatorUrl?: string;
  paymentMetadata?: DashboardProps['paymentMetadata'];
}) {
  const [account, setAccount] = useState<Address>();
  const [walletError, setWalletError] = useState('');
  const revision = useRef(0);
  const updateAccount = useCallback((addresses: readonly string[]) => {
    const selected = addresses[0];
    const next = selected && isAddress(selected) ? selected : undefined;
    revision.current++;
    setAccount(next);
    setWalletError('');
  }, []);
  useEffect(() => {
    const provider = injectedWallet();
    if (!provider) return;
    let active = true;
    const initialRevision = revision.current;
    const disconnect = () => updateAccount([]);
    provider.on?.('accountsChanged', updateAccount);
    provider.on?.('disconnect', disconnect);
    void provider.request({ method: 'eth_accounts' }).then(
      (addresses) => {
        if (active && revision.current === initialRevision)
          updateAccount(addresses);
      },
      () => undefined,
    );
    return () => {
      active = false;
      provider.removeListener?.('accountsChanged', updateAccount);
      provider.removeListener?.('disconnect', disconnect);
    };
  }, [updateAccount]);
  const connect = async () => {
    const provider = injectedWallet();
    if (!provider) {
      setWalletError(
        'Install or unlock an injected browser wallet to connect.',
      );
      return;
    }
    try {
      const addresses = await provider.request({
        method: 'eth_requestAccounts',
      });
      updateAccount(addresses);
      if (!addresses.length)
        setWalletError('Select an account in your wallet.');
    } catch (error) {
      setWalletError(
        error instanceof Error ? error.message : 'Wallet connection failed.',
      );
    }
  };
  const adapter = useMemo(
    () =>
      createAdapter(
        async (chainId, selected) => {
          const provider = injectedWallet();
          const chain = networks.get(chainId);
          if (!provider || !chain)
            throw new Error('Wallet network unavailable.');
          const wallet = createWalletClient({
            chain,
            account: selected,
            transport: custom(provider, { retryCount: 0 }),
          });
          const requireAccount = async () => {
            const [active] = await wallet.getAddresses();
            if (!active || !isAddressEqual(active, selected))
              throw new Error(
                'The selected wallet account changed. Review the action and try again.',
              );
          };
          await requireAccount();
          if ((await wallet.getChainId()) !== chainId) {
            const switchChain = () =>
              provider.request({
                method: 'wallet_switchEthereumChain',
                params: [{ chainId: numberToHex(chainId) }],
              });
            try {
              await switchChain();
            } catch (error) {
              if (!unknownNetwork(error)) throw error;
              await wallet.addChain({ chain });
              if ((await wallet.getChainId()) !== chainId) await switchChain();
            }
          }
          await requireAccount();
          return wallet;
        },
        () => account,
      ),
    [account, createAdapter, networks],
  );
  return (
    <Dashboard
      adapter={adapter}
      account={account}
      connect={() => {
        void connect();
      }}
      walletError={walletError}
      environmentLabel={environmentLabel}
      headerTools={headerTools}
      networks={networks}
      {...(paymentMetadata !== undefined ? { paymentMetadata } : {})}
      {...(facilitatorUrl ? { facilitatorUrl } : {})}
    />
  );
}
