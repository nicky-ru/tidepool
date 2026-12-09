import { defineConfig } from 'vite';
import { pooledLocal } from './pooled-local.js';

export default defineConfig({
  plugins: [
    {
      name: 'treasury-setup-proxy',
      configureServer(server) {
        // The pooled middleware handles all other /api/v02 routes.
        server.middlewares.use((req, res, next) => {
          if (req.url?.startsWith('/_agent_gateway')) {
            res.writeHead(404).end();
            return;
          }
          if (
            /^\/api\/(?:v02\/(?:agent|treasury-setups)|v1|deployments)(?:\/|$|\?)/.test(
              req.url ?? '',
            )
          ) {
            if (
              req.headers.origin &&
              req.headers.origin !== 'http://' + req.headers.host
            ) {
              res.writeHead(403).end();
              return;
            }
            req.url = '/_agent_gateway' + req.url;
          }
          next();
        });
      },
    },
    pooledLocal(),
  ],
  server: {
    proxy: {
      '/_agent_gateway/api/': {
        target: process.env.POOLED_MERCHANT_URL ?? 'http://127.0.0.1:3001',
        rewrite: (path) => path.slice('/_agent_gateway'.length),
      },
    },
  },
});
