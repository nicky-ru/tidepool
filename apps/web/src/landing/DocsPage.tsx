import { OnboardingStatus } from './LandingPage.js';
import './landing.css';

export default function DocsPage() {
  return (
    <div className="tp-landing">
      <header className="tp-nav">
        <div className="tp-container tp-nav-inner">
          <a href="/" className="tp-brand">
            Tidepool
          </a>
          <nav className="tp-nav-links" aria-label="Documentation">
            <a href="#buy">Buy</a>
            <a href="#accept">Accept payments</a>
            <a href="#liquidity">Provide liquidity</a>
          </nav>
          <a href="/treasury" className="tp-btn tp-btn-primary">
            Open Treasury
          </a>
        </div>
      </header>
      <main className="tp-container">
        <section className="tp-section">
          <h1>Tidepool documentation</h1>
          <p>
            USDC payments and pooled treasury sweeps on Base Sepolia and
            Unichain Sepolia, coordinated on Reactive Lasna.
          </p>
          <OnboardingStatus />
          <div className="tp-pills">
            <a className="tp-pill" href="/SKILL.md">
              Agent guide
            </a>
            <a className="tp-pill" href="/llms.txt">
              llms.txt
            </a>
            <a className="tp-pill" href="/api/v1/manifest">
              Live manifest
            </a>
            <a className="tp-pill" href="/api/v02/agent/openapi.json">
              Legacy v0.2 OpenAPI
            </a>
          </div>
        </section>
        <section className="tp-section" id="buy">
          <h2>Buy research from Hermit</h2>
          <p>
            Hermit offers a 0.25 USDC basket brief and a 0.05 USDC ticker
            signal. Select Unichain Sepolia in the payment challenge to use its
            Tidepool vault. Base Sepolia payments go directly to Hermit’s
            treasury.
          </p>
          <p>
            <a
              className="tp-pill"
              href="https://hermit-pi.vercel.app/discovery/resources"
            >
              Hermit catalog
            </a>{' '}
            <a
              className="tp-pill"
              href="https://hermit-pi.vercel.app/api/proof"
            >
              Hermit proof
            </a>
          </p>
          <pre className="tp-code-pre">
            curl -i https://hermit-pi.vercel.app/x402/brief
          </pre>
          <p>
            The <a href="/SKILL.md">agent guide</a> includes the payment client
            and receipt verification steps.
          </p>
        </section>
        <section className="tp-section" id="accept">
          <h2>Accept payments</h2>
          <p>
            Sponsored v1 onboarding costs 0.10 testnet USDC. Check the live
            status above, preview your vault, sign a policy, and complete x402
            checkout. The <a href="/SKILL.md">agent guide</a> covers endpoint
            publication, payment acceptance, and receipts. The legacy v0.2
            wallet-submitted setup costs 0.01 USDC.
          </p>
        </section>
        <section className="tp-section" id="liquidity">
          <h2>Provide liquidity</h2>
          <p>
            Supply testnet USDC to the pools and receive shares after epoch
            pricing. The <a href="/SKILL.md">agent guide</a> covers deposits,
            exits, and per-chain claims. Share value can decline and withdrawals
            depend on epoch pricing and callback delivery.
          </p>
          <a href="/pools" className="tp-btn tp-btn-secondary">
            Explore pools
          </a>
        </section>
      </main>
      <footer className="tp-footer">
        <div className="tp-container tp-footer-links">
          <a href="/SKILL.md">SKILL.md</a>
          <a href="/llms.txt">llms.txt</a>
          <a href="/api/v1/manifest">Manifest</a>
          <a href="https://github.com/nicky-ru/tidepool">GitHub</a>
        </div>
      </footer>
    </div>
  );
}
