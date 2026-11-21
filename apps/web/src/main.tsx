import { createRoot } from 'react-dom/client';
import { useMemo, useState } from 'react';
import {
  fixture,
  fixtureNames,
  MockTreasuryAdapter,
  type FixtureName,
} from '@reactive402/testkit';
import { Dashboard } from './App.js';
import './styles.css';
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
    <>
      <div className="preview">
        <label>
          Simulation scenario{' '}
          <select
            value={name}
            onChange={(e) => {
              setName(e.target.value as FixtureName);
              setMakerToppedUp(false);
            }}
          >
            {fixtureNames.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        {name === 'depleted' && !makerToppedUp && (
          <button onClick={() => setMakerToppedUp(true)}>
            Simulate maker top-up
          </button>
        )}
      </div>
      <Dashboard
        key={`${name}-${makerToppedUp}`}
        adapter={adapter}
        account={connected ? adapter.snapshot.config.merchant : undefined}
        connect={() => connect(true)}
        walletLabel="Use simulated merchant"
        now={() => 1000}
      />
    </>
  );
}
createRoot(document.getElementById('root')!).render(<LocalPreview />);
