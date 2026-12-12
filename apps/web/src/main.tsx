import { createRoot } from 'react-dom/client';
import LandingPage from './landing/LandingPage.js';
import DocsPage from './landing/DocsPage.js';
import PooledApp from './pooled/PooledApp.js';

const { pathname, search, hash } = window.location;
if (/^\/testnet\/?$/.test(pathname)) {
  window.history.replaceState(null, '', '/treasury' + search + hash);
}

const isLanding = window.location.pathname === '/';
const appPath =
  /^\/(?:treasury(?:\/(?:corrective|rebalancing|withdraw|vaults\/[^/]+|intents\/[^/]+|receipts\/[^/]+\/[^/]+))?|pools(?:\/[^/]+)?|liquidity|flow|operator\/v02(?:\/intents\/[^/]+)?)\/?$/;

createRoot(document.getElementById('root')!).render(
  isLanding ? (
    <LandingPage />
  ) : window.location.pathname.replace(/\/$/, '') === '/docs' ? (
    <DocsPage />
  ) : appPath.test(window.location.pathname) ? (
    <PooledApp />
  ) : (
    <main>
      <h1>Page not found</h1>
      <a href="/">Return to Tidepool</a>
    </main>
  ),
);
