import { createRoot } from 'react-dom/client';
import PooledApp from './pooled/PooledApp.js';

const { pathname, search, hash } = window.location;
if (pathname === '/' || /^\/testnet\/?$/.test(pathname)) {
  window.history.replaceState(null, '', '/treasury' + search + hash);
}

createRoot(document.getElementById('root')!).render(<PooledApp />);
