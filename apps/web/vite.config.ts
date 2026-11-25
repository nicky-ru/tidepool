import { defineConfig } from 'vite';
import { pooledLocal } from './pooled-local.js';

export default defineConfig({
  plugins: [pooledLocal()],
});
