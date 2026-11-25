import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { pooledLocal } from './pooled-local.js';
import { testnetRpc } from './testnet-rpc.js';

export default defineConfig({
  plugins: [tailwindcss(), testnetRpc(), pooledLocal()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
});
