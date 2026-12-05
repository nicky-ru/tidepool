import { createRoot } from 'react-dom/client';
import LandingPage from './landing/LandingPage.js';
import PooledApp from './pooled/PooledApp.js';

const { pathname, search, hash } = window.location;
if (/^\/testnet\/?$/.test(pathname)) {
  window.history.replaceState(null, '', '/treasury' + search + hash);
}

const isLanding = window.location.pathname === '/';

createRoot(document.getElementById('root')!).render(
  isLanding ? <LandingPage /> : <PooledApp />,
);
