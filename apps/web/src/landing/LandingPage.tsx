import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Droplets,
  ExternalLink,
  Play,
  Terminal,
  Wallet,
  Waves,
} from 'lucide-react';
import { pooledTestnetDeployment } from '@reactive402/shared/pooled';
import { HeroCanvas } from './HeroCanvas.js';
import './landing.css';

const GITHUB_URL = 'https://github.com/nicky-ru/tidepool';
const DEMO_VIDEO_URL =
  (import.meta.env.VITE_DEMO_VIDEO_URL as string | undefined) ||
  'https://youtu.be/B0a4o2GUy6E';

const RECEIPTS = [
  {
    label: 'Lasna Commit',
    chain: 'Lasna',
    color: '#2EE6C9',
    href: 'https://lasna.reactscan.net/tx/0x2810685ecf97a8b692c55270bee9a11cd3ef4fa03bcedcffc84837105a3a445b',
  },
  {
    label: 'Base Debit',
    chain: 'Base',
    color: '#3B7BFF',
    href: 'https://sepolia.basescan.org/tx/0x1bc48913d58bd20bb8a4a63e11131bf739b366f75263a21d88e14d9e1b83d01a',
  },
  {
    label: 'Unichain Payout',
    chain: 'Unichain',
    color: '#FF3FB4',
    href: 'https://sepolia.uniscan.xyz/tx/0xaadc198cba4af67a39128898eec406290cf6a800c31bb1cb391cb9df4f2c98df',
  },
  {
    label: 'Base Fee Allocation',
    chain: 'Base',
    color: '#FFC857',
    href: 'https://sepolia.basescan.org/tx/0x8ca2e49735bd7eac2468163cb4c4f688056874ab1a106262d470f00be1e69ce5',
  },
  {
    label: 'Lasna Finalization',
    chain: 'Lasna',
    color: '#2EE6C9',
    href: 'https://lasna.reactscan.net/tx/0x332d8cce5ed0b6430dbb062db07f7535623201d7ff135525e94413a4aa19f222',
  },
];

const ROUTE_META: Record<
  number,
  { label: string; color: string; explorer: string }
> = {
  84532: {
    label: 'Base Sepolia (84532)',
    color: '#3B7BFF',
    explorer: 'https://sepolia.basescan.org/address/',
  },
  1301: {
    label: 'Unichain Sepolia (1301)',
    color: '#FF3FB4',
    explorer: 'https://sepolia.uniscan.xyz/address/',
  },
};

const CONTRACTS = [
  {
    chain: `Reactive Lasna (${pooledTestnetDeployment.coordinator.chainId})`,
    color: '#2EE6C9',
    explorer: 'https://lasna.reactscan.net/address/',
    items: [
      {
        name: 'PooledCoordinator',
        address: pooledTestnetDeployment.coordinator.address,
      },
      ...(pooledTestnetDeployment.coordinator.automator
        ? [
            {
              name: 'SweepAutomator',
              address: pooledTestnetDeployment.coordinator.automator,
            },
          ]
        : []),
      {
        name: 'TreasuryMandates',
        address: pooledTestnetDeployment.coordinator.mandates,
      },
      {
        name: 'PoolShareRegister',
        address: pooledTestnetDeployment.pool.shareRegister,
      },
    ],
  },
  ...pooledTestnetDeployment.routes.map((route) => {
    const meta = ROUTE_META[route.chainId] ?? {
      label: `Chain ${route.chainId}`,
      color: '#2EE6C9',
      explorer: '',
    };
    return {
      chain: meta.label,
      color: meta.color,
      explorer: meta.explorer,
      items: [
        { name: 'PooledRouter', address: route.router },
        { name: 'PoolVault', address: route.poolVault },
      ],
    };
  }),
];

const DISCOVERY_LINKS = [
  { label: 'SKILL.md', href: '/SKILL.md', color: '#2EE6C9' },
  { label: 'llms.txt', href: '/llms.txt', color: '#3B7BFF' },
  { label: '/api/v1/manifest', href: '/api/v1/manifest', color: '#FF3FB4' },
  {
    label: 'agent-registration.json',
    href: '/.well-known/agent-registration.json',
    color: '#FFC857',
  },
];

const AGENT_SNIPPET = `# 1. Read zero-clone onboarding skill & live protocol manifest
curl -s https://tidepool-jade.vercel.app/SKILL.md
curl -s https://tidepool-jade.vercel.app/api/v1/manifest

# 2. Preview deterministic vault + EIP-712 SetPolicy schema
curl -s "https://tidepool-jade.vercel.app/api/v1/onboard/preview?ownerAddress=0xYOUR_EOA&sourceChainId=84532"

# 3. One-shot x402 ($0.10 USDC on Base or Unichain, zero lREACT needed):
POST /api/v1/onboard  # 402 Payment Required -> PAYMENT-SIGNATURE`;

function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function TidepoolMark() {
  return (
    <span className="tp-brand-mark" aria-hidden="true">
      <Waves size={17} strokeWidth={2.2} />
    </span>
  );
}

export function OnboardingStatus() {
  const [status, setStatus] = useState('Checking sponsored onboarding status…');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/v1/manifest', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Manifest unavailable');
        const manifest: unknown = await response.json();
        const onboarding = (
          manifest as {
            onboarding?: { enabled?: unknown; acceptedChains?: unknown };
          }
        )?.onboarding;
        if (
          typeof onboarding?.enabled !== 'boolean' ||
          !Array.isArray(onboarding.acceptedChains)
        )
          throw new Error('Invalid manifest');
        setStatus(
          onboarding.enabled
            ? `Sponsored onboarding configured. Fee payment chains: ${onboarding.acceptedChains.map((chain: number) => ROUTE_META[chain]?.label ?? `Chain ${chain}`).join(', ')}.`
            : 'Sponsored onboarding is currently unavailable. Check the manifest before starting.',
        );
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setStatus(
            'Onboarding status could not be loaded. Check the manifest before starting.',
          );
      });
    return () => controller.abort();
  }, []);
  return <p role="status">{status}</p>;
}

export default function LandingPage() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(AGENT_SNIPPET);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="tp-landing">
      <header className="tp-nav">
        <div className="tp-container tp-nav-inner">
          <a href="/" className="tp-brand">
            <TidepoolMark />
            <span>Tidepool</span>
          </a>

          <nav className="tp-nav-links" aria-label="Primary">
            <a href="#how-it-works">How it works</a>
            <a href="#testnet-proof">Testnet proof</a>
            <a href="/docs">Docs</a>
            <a href="/SKILL.md">SKILL.md</a>
            <a href="/llms.txt">llms.txt</a>
          </nav>

          <a href="/treasury" className="tp-btn tp-btn-primary">
            Launch App
            <ArrowRight size={15} />
          </a>
        </div>
      </header>

      <main>
        <section className="tp-hero">
          <div className="tp-container">
            <div className="tp-hero-copy">
              <div className="tp-eyebrow">
                <span className="tp-eyebrow-dot" aria-hidden="true" />
                Built on Reactive Network · Live on Base Sepolia &amp; Unichain
                Sepolia
              </div>
              <h1>Accept USDC on Base Sepolia and Unichain Sepolia.</h1>
              <p className="tp-hero-sub">
                Non-custodial cross-chain USDC treasury and x402 payment
                acceptance for AI agents and merchants. Set a rule to sweep
                testnet payments to your preferred supported chain.
              </p>
              <div className="tp-hero-actions">
                <a href="/treasury" className="tp-btn tp-btn-primary">
                  Open Treasury
                  <ArrowRight size={15} />
                </a>
                <a href="/pools" className="tp-btn tp-btn-secondary">
                  Provide Liquidity
                </a>
                <a
                  href={DEMO_VIDEO_URL}
                  className="tp-btn tp-btn-ghost"
                  target={
                    DEMO_VIDEO_URL.startsWith('http') ? '_blank' : undefined
                  }
                  rel={
                    DEMO_VIDEO_URL.startsWith('http') ? 'noreferrer' : undefined
                  }
                >
                  <Play size={14} />
                  Watch 3-min Demo
                </a>
              </div>
            </div>

            <div className="tp-stage-frame">
              <div className="tp-stage-bar">
                <div className="tp-stage-chains">
                  <span>
                    <span
                      className="tp-chip-dot"
                      style={{ background: '#3B7BFF' }}
                    />
                    Base Sepolia
                  </span>
                  <span>
                    <span
                      className="tp-chip-dot"
                      style={{ background: '#FF3FB4' }}
                    />
                    Unichain Sepolia
                  </span>
                  <span>
                    <span
                      className="tp-chip-dot"
                      style={{ background: '#2EE6C9' }}
                    />
                    Reactive Lasna
                  </span>
                </div>
                <span>No bridges · On-chain callbacks</span>
              </div>
              <HeroCanvas />
            </div>
          </div>
        </section>

        <section id="how-it-works" className="tp-section">
          <div className="tp-container">
            <div className="tp-section-head">
              <div className="tp-kicker">How it works</div>
              <h2>Accept on two testnets. Settle where you spend.</h2>
              <p className="tp-section-desc">
                Micropayments land in your own non-custodial vaults on each
                chain. Reactive Network watches thresholds and coordinates
                pooled LP settlement without bridging tokens.
              </p>
            </div>

            <div className="tp-grid-3">
              <article className="tp-card">
                <div className="tp-step-num">01</div>
                <h3>Accept payments (x402)</h3>
                <p>
                  Buyers pay gasless USDC micropayments (0 ETH) into your
                  non-custodial vault on any supported chain via EIP-3009
                  authorization.
                </p>
              </article>

              <article className="tp-card">
                <div className="tp-step-num">02</div>
                <h3>Set one rule</h3>
                <p>
                  Publish a Sweep mandate on Reactive Lasna — for example, when
                  your Base Sepolia vault reaches its threshold, settle on
                  Unichain Sepolia.
                </p>
              </article>

              <article className="tp-card">
                <div className="tp-step-num">03</div>
                <h3>Reactive coordinates — no bridges</h3>
                <p>
                  LP pools fund destination payouts while Reactive Network
                  authorizes prepare, commit, debit, payout, and fee allocation
                  through on-chain callbacks.
                </p>
              </article>
            </div>
          </div>
        </section>

        <section className="tp-section">
          <div className="tp-container">
            <div className="tp-section-head">
              <div className="tp-kicker">Two roles</div>
              <h2>Built for autonomous agents, merchants, and LPs.</h2>
            </div>

            <div className="tp-grid-2">
              <article className="tp-role-card">
                <div>
                  <div className="tp-role-tag">
                    <Wallet size={14} />
                    Merchants &amp; AI Agents
                  </div>
                  <h3>Non-custodial cross-chain treasury</h3>
                  <ul className="tp-role-list">
                    <li>
                      Deterministic per-chain vaults deployed via{' '}
                      <code>PooledRouter</code>.
                    </li>
                    <li>
                      Autonomous x402 onboarding at <code>/api/v1/onboard</code>{' '}
                      &amp; <code>/SKILL.md</code> (plus legacy{' '}
                      <code>/api/v02/agent</code>).
                    </li>
                    <li>
                      Withdraw unreserved USDC directly from your vaults
                      anytime.
                    </li>
                  </ul>
                </div>
                <div>
                  <a href="/treasury" className="tp-btn tp-btn-primary">
                    Open Treasury
                    <ArrowRight size={15} />
                  </a>
                </div>
              </article>

              <article className="tp-role-card">
                <div>
                  <div className="tp-role-tag">
                    <Droplets size={14} />
                    Liquidity Providers
                  </div>
                  <h3>Earn sweep fees across pooled chains</h3>
                  <ul className="tp-role-list">
                    <li>
                      Supply USDC into Base Sepolia &amp; Unichain Sepolia{' '}
                      <code>PoolVault</code>s.
                    </li>
                    <li>
                      Earn your share of sweep fees (0.20% LPs / 0.10% protocol
                      in testnet runs).
                    </li>
                    <li>
                      Tracked via two-chain epoch NAV in{' '}
                      <code>PoolShareRegister</code> on Lasna.
                    </li>
                  </ul>
                </div>
                <div>
                  <a href="/pools" className="tp-btn tp-btn-secondary">
                    Explore Pools
                    <ArrowRight size={15} />
                  </a>
                </div>
              </article>
            </div>
          </div>
        </section>

        <section id="testnet-proof" className="tp-section">
          <div className="tp-container">
            <div className="tp-section-head">
              <div className="tp-kicker">Verified testnet proof</div>
              <h2>Measured on Base Sepolia, Unichain Sepolia &amp; Lasna.</h2>
              <p className="tp-section-desc">
                Public testnet receipts from <code>pooled-testnet-002</code> and
                live contract addresses from{' '}
                <code>{pooledTestnetDeployment.release}</code>.
              </p>
            </div>

            <div className="tp-proof-block">
              <p className="tp-proof-title">
                pooled-testnet-004 · Hermit payment and checkout-triggered Sweep
              </p>
              <p>
                Hermit received 0.25 USDC on Unichain Sepolia. Its recovery
                worker opened a pooled Sweep and 0.1994 USDC reached its Base
                Sepolia treasury.
              </p>
              <div className="tp-pills">
                <a
                  className="tp-pill"
                  href="https://sepolia.uniscan.xyz/tx/0x7c68990050978758e18d94b43aafede25534646360f7b4b5f2df042d48b2ce1f"
                >
                  Payment
                </a>
                <a
                  className="tp-pill"
                  href="https://sepolia.basescan.org/tx/0xdaf7a3e45af4b777f61d19d86730a9618ed6c11fb36b715876b4e7c99f7e0f31"
                >
                  Payout
                </a>
                <a
                  className="tp-pill"
                  href="https://lasna.reactscan.net/tx/0x7773390bc376c779fd121ed8977acd8168bd24bca3f12cf7e49a6d47c49adfed"
                >
                  Finalization
                </a>
              </div>
            </div>

            <div className="tp-metrics">
              <div className="tp-metric">
                <div className="tp-metric-value">~5s</div>
                <div className="tp-metric-label">Historical 002 Sweep</div>
                <div className="tp-metric-sub">15:16:37 → 15:16:42 UTC</div>
              </div>
              <div className="tp-metric">
                <div className="tp-metric-value">85</div>
                <div className="tp-metric-label">Mined Testnet Txs</div>
                <div className="tp-metric-sub">pooled-testnet-002 ledger</div>
              </div>
              <div className="tp-metric">
                <div className="tp-metric-value">0.30%</div>
                <div className="tp-metric-label">Sweep Fee</div>
                <div className="tp-metric-sub">0.20% LPs / 0.10% protocol</div>
              </div>
              <div className="tp-metric">
                <div className="tp-metric-value">0 ETH</div>
                <div className="tp-metric-label">Buyer Gas</div>
                <div className="tp-metric-sub">EIP-3009 sponsored x402</div>
              </div>
            </div>

            <div className="tp-proof-block">
              <p className="tp-proof-title">
                pooled-testnet-002 · Full-loop explorer receipts (Base →
                Unichain, 10,000 atomic USDC)
              </p>
              <div className="tp-pills">
                {RECEIPTS.map((r) => (
                  <a
                    key={r.label}
                    href={r.href}
                    target="_blank"
                    rel="noreferrer"
                    className="tp-pill"
                  >
                    <span
                      className="tp-chip-dot"
                      style={{ background: r.color, marginRight: 0 }}
                    />
                    {r.label}
                    <ExternalLink size={12} />
                  </a>
                ))}
              </div>
            </div>

            <div className="tp-proof-block">
              <p className="tp-proof-title">
                {pooledTestnetDeployment.release} · Live testnet contract
                addresses
              </p>
              <div className="tp-contracts-grid">
                {CONTRACTS.map((group) => (
                  <div key={group.chain} className="tp-contract-col">
                    <div className="tp-contract-chain">
                      <span>
                        <span
                          className="tp-chip-dot"
                          style={{ background: group.color }}
                        />
                        {group.chain}
                      </span>
                    </div>
                    {group.items.map((item) => (
                      <div key={item.name} className="tp-contract-row">
                        <span>{item.name}</span>
                        <a
                          href={`${group.explorer}${item.address}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {shortAddr(item.address)}
                        </a>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section className="tp-section">
          <div className="tp-container">
            <div className="tp-section-head">
              <div className="tp-kicker">Autonomous agent quickstart</div>
              <h2>Onboard an agent over HTTP — no repo clone required.</h2>
              <p className="tp-section-desc">
                Agents read <code>/SKILL.md</code> and live quotes at{' '}
                <code>/api/v1/quote</code>, pay a one-shot $0.10 USDC x402 fee
                on Base Sepolia or Unichain Sepolia, and receive a sponsored
                vault and Sweep mandate on Lasna with zero lREACT required.
              </p>
            </div>

            <OnboardingStatus />
            <div className="tp-code-card">
              <div className="tp-code-head">
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <Terminal size={14} />
                  GET /SKILL.md → GET /api/v1/manifest → POST /api/v1/onboard
                </span>
                <button
                  type="button"
                  className="tp-copy-btn"
                  onClick={() => {
                    void handleCopy();
                  }}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="tp-code-pre">
                <code>
                  <span className="tp-code-comment">
                    # 1. Read zero-clone onboarding skill &amp; live protocol
                    manifest
                  </span>
                  {'\n'}
                  <span className="tp-code-accent">GET</span> /SKILL.md ·{' '}
                  <span className="tp-code-accent">GET</span> /api/v1/manifest
                  {'\n\n'}
                  <span className="tp-code-comment">
                    # 2. Preview deterministic vault + EIP-712 SetPolicy schema
                  </span>
                  {'\n'}
                  <span className="tp-code-accent">GET</span>{' '}
                  /api/v1/onboard/preview?ownerAddress=0x…&amp;sourceChainId=84532
                  {'\n\n'}
                  <span className="tp-code-comment">
                    # 3. One-shot x402 ($0.10 USDC on Base or Unichain, zero
                    lREACT needed):
                  </span>
                  {'\n'}
                  <span className="tp-code-accent">
                    POST
                  </span> /api/v1/onboard{' '}
                  <span className="tp-code-amber">402 Payment Required</span>{' '}
                  <span className="tp-code-comment">→ PAYMENT-SIGNATURE</span>
                </code>
              </pre>
            </div>

            <div className="tp-pills" style={{ marginTop: 14 }}>
              {DISCOVERY_LINKS.map((item) => (
                <a key={item.href} href={item.href} className="tp-pill">
                  <span
                    className="tp-chip-dot"
                    style={{ background: item.color, marginRight: 0 }}
                  />
                  {item.label}
                  <ExternalLink size={12} />
                </a>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="tp-footer">
        <div className="tp-container">
          <div className="tp-footer-inner">
            <a href="/" className="tp-brand">
              <TidepoolMark />
              <span>Tidepool</span>
            </a>

            <div className="tp-footer-links">
              <a href="/treasury">Treasury</a>
              <a href="/pools">Pools</a>
              <a href="/liquidity">Liquidity</a>
              <a href="/operator/v02">Operator</a>
              <a href="/SKILL.md">SKILL.md</a>
              <a href="/llms.txt">llms.txt</a>
              <a href="/api/v1/manifest">Manifest</a>
              <a href="/.well-known/agent-registration.json">ERC-8004</a>
              <a href={GITHUB_URL} target="_blank" rel="noreferrer">
                GitHub
              </a>
            </div>
          </div>
          <p className="tp-footer-note">
            Testnet deployment on Base Sepolia, Unichain Sepolia &amp; Reactive
            Lasna. Additional chains on roadmap.
          </p>
        </div>
      </footer>
    </div>
  );
}
