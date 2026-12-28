import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname, 'demo'),
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: resolve(import.meta.dirname, 'demo/dist'),
    emptyOutDir: true,
    target: 'es2022',
  },
});
