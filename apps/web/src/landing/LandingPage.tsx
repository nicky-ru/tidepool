import { useState } from 'react';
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

const CONTRACTS = [
  {
    chain: 'Reactive Lasna (5318007)',
    color: '#2EE6C9',
    explorer: 'https://lasna.reactscan.net/address/',
    items: [
      {
        name: 'PooledCoordinator',
        address: '0xfbeAd7852C8F80099a58B5A1aa775a779b7fD870',
      },
      {
        name: 'SweepAutomator',
        address: '0xfBAd3a1d810D597A6B6f580F3789675799Ef3B33',
      },
      {
        name: 'TreasuryMandates',
        address: '0xA2Fb13F8bf871f8dDbBFaA5Fd9582062c2bb36a4',
      },
      {
        name: 'PoolShareRegister',
        address: '0x723B0a1a2C7B68991F930CC15FD741343C8Dd4bD',
      },
    ],
  },
  {
    chain: 'Base Sepolia (84532)',
    color: '#3B7BFF',
    explorer: 'https://sepolia.basescan.org/address/',
    items: [
      {
        name: 'PooledRouter',
        address: '0x0644744193C5Faf3fa469e865659ebfB33Be0071',
      },
      {
        name: 'PoolVault',
        address: '0x55F5B21DE4B12Ecf99f3477A0428BAe67261Cec5',
      },
    ],
  },
  {
    chain: 'Unichain Sepolia (1301)',
    color: '#FF3FB4',
    explorer: 'https://sepolia.uniscan.xyz/address/',
    items: [
      {
        name: 'PooledRouter',
        address: '0x6400a72D9e194667A3f9cfc5451Fa3843BF9C12A',
      },
      {
        name: 'PoolVault',
        address: '0x0644744193C5Faf3fa469e865659ebfB33Be0071',
      },
    ],
  },
];

const AGENT_SNIPPET = `# 1. Discover deployment metadata & OpenAPI
curl -s https://your-host/api/v02/agent

# 2. Request onboarding -> 402 Payment Required (0.01 USDC EIP-3009)
# 3. Sign x402 payment, deploy vault & publish Sweep mandate:
pnpm --filter @reactive402/merchant-api agent:setup`;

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
            <a href={GITHUB_URL} target="_blank" rel="noreferrer">
              Docs / GitHub
            </a>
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
              <h1>Get paid on any chain. Set one rule. Forget it.</h1>
              <p className="tp-hero-sub">
                Non-custodial cross-chain USDC treasury and x402 payment
                acceptance for AI agents and merchants. Accept micropayments
                anywhere, settle where you spend — no bridges.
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
              <h2>Accept everywhere. Settle where you spend.</h2>
              <p className="tp-section-desc">
                Micropayments land in your own non-custodial vaults on each
                chain. Reactive Network watches thresholds and coordinates
                pooled LP settlement without bridging tokens.
              </p>
            </div>

            <div className="tp-grid-3">
              <article className="tp-card">
                <div className="tp-step-num">01</div>
                <h3>Accept everywhere (x402)</h3>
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
                      Autonomous x402 onboarding at <code>/api/v02/agent</code>{' '}
                      with OpenAPI discovery.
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
                live contract addresses from <code>pooled-testnet-003</code>.
              </p>
            </div>

            <div className="tp-metrics">
              <div className="tp-metric">
                <div className="tp-metric-value">~5s</div>
                <div className="tp-metric-label">Measured Sweep</div>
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
                pooled-testnet-003 · Live testnet contract addresses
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
              <h2>Onboard an agent in one command.</h2>
              <p className="tp-section-desc">
                Agents discover deployment metadata over HTTP, pay a gasless
                0.01 USDC setup fee via x402, deploy their source vault, and
                publish a Sweep mandate on Lasna.
              </p>
            </div>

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
                  GET /api/v02/agent → 402 Payment Required → agent:setup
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
                    # 1. Discover deployment metadata &amp; OpenAPI
                  </span>
                  {'\n'}
                  <span className="tp-code-accent">GET</span> /api/v02/agent
                  {'\n\n'}
                  <span className="tp-code-comment">
                    # 2. Request onboarding →{' '}
                  </span>
                  <span className="tp-code-amber">402 Payment Required</span>
                  <span className="tp-code-comment"> (0.01 USDC EIP-3009)</span>
                  {'\n'}
                  <span className="tp-code-comment">
                    # 3. Sign x402 payment, deploy vault &amp; publish Sweep
                    mandate:
                  </span>
                  {'\n'}
                  pnpm --filter @reactive402/merchant-api agent:setup
                </code>
              </pre>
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
