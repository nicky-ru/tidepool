import { createRoot } from 'react-dom/client';
import { lazy, Suspense, useMemo, useState } from 'react';
import {
  fixture,
  fixtureNames,
  MockTreasuryAdapter,
  type FixtureName,
} from '@reactive402/testkit';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Dashboard } from './App.js';
import './styles.css';

const PooledApp = lazy(() => import('./pooled/PooledApp.js'));
const TestnetDashboard = lazy(() => import('./TestnetDashboard.js'));
function LocalPreview() {
  const [name, setName] = useState<FixtureName>('waiting');
  const [connected, connect] = useState(false);
  const [makerToppedUp, setMakerToppedUp] = useState(false);
  const adapter = useMemo(() => {
    const snapshot = fixture(name);
    if (name === 'depleted' && makerToppedUp) {
      snapshot.balances[0]!.maker = { kind: 'known', value: 20_000_000n };
    }
    return new MockTreasuryAdapter(snapshot, () => 1000);
  }, [name, makerToppedUp]);
  return (
    <Dashboard
      headerTools={
        <>
          <Button variant="outline" size="sm" asChild>
            <a href="/testnet">Open live testnet</a>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <a href="/pools">Pooled treasury</a>
          </Button>
          <label>
            Simulation scenario{' '}
            <NativeSelect
              value={name}
              onChange={(e) => {
                setName(e.target.value as FixtureName);
                setMakerToppedUp(false);
              }}
            >
              {fixtureNames.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </NativeSelect>
          </label>
          {name === 'depleted' && !makerToppedUp && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setMakerToppedUp(true)}
            >
              Simulate maker top-up
            </Button>
          )}
        </>
      }
      key={`${name}-${makerToppedUp}`}
      adapter={adapter}
      account={connected ? adapter.snapshot.config.merchant : undefined}
      connect={() => connect(true)}
      walletLabel="Use simulated merchant"
      now={() => 1000}
    />
  );
}
createRoot(document.getElementById('root')!).render(
  /^\/(?:pools|liquidity|treasury|operator\/v02)(?:\/|$)/.test(
    window.location.pathname,
  ) ? (
    <Suspense
      fallback={
        <main className="loading" role="status">
          Opening workspace…
        </main>
      }
    >
      <PooledApp />
    </Suspense>
  ) : /^\/testnet\/?$/.test(window.location.pathname) ? (
    <Suspense
      fallback={
        <main className="loading" role="status">
          Loading the testnet dashboard…
        </main>
      }
    >
      <TestnetDashboard />
    </Suspense>
  ) : (
    <LocalPreview />
  ),
);
