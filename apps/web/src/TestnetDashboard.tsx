import { useEffect, useState } from 'react';
import {
  createViemTreasuryAdapter,
  type StaticChainMetadata,
} from '@reactive402/shared';
import {
  createTestnetClients,
  readTestnetPaymentMetadata,
  testnetDeployment,
  testnetNetworks,
} from '@reactive402/shared/testnet';
import { Button } from '@/components/ui/button';
import { InjectedDashboard } from './InjectedDashboard.js';

const clients = createTestnetClients(
  import.meta.env.DEV
    ? new Map(
        [...testnetNetworks.keys()].map((chainId) => [
          chainId,
          `/api/testnet-rpc/${chainId}`,
        ]),
      )
    : undefined,
);
type CreateAdapter = React.ComponentProps<
  typeof InjectedDashboard
>['createAdapter'];
const createAdapter: CreateAdapter = (wallet, walletAccount) =>
  createViemTreasuryAdapter({
    ...testnetDeployment,
    clients,
    wallet,
    walletAccount,
  });

export default function TestnetDashboard() {
  const [metadata, setMetadata] = useState<ReadonlyMap<
    number,
    Pick<StaticChainMetadata, 'tokenName' | 'tokenVersion'>
  > | null>(null);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const verify = async () => {
      try {
        const chains = await readTestnetPaymentMetadata(clients);
        if (active) setMetadata(new Map(chains.map((c) => [c.chainId, c])));
      } catch {
        if (active) timer = setTimeout(() => void verify(), 15000);
      }
    };
    void verify();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return (
    <InjectedDashboard
      networks={testnetNetworks}
      createAdapter={createAdapter}
      environmentLabel={`Live · ${testnetDeployment.release}`}
      paymentMetadata={metadata}
      headerTools={
        <Button variant="outline" size="sm" asChild>
          <a href="/">Open simulation</a>
        </Button>
      }
    />
  );
}
