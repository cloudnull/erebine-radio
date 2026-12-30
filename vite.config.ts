import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The page talks only to this origin, so /api and /audio go to Express.
// The Erebine key never appears here — the proxy target is server-side only.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8787', changeOrigin: true },
      '/audio': { target: 'http://localhost:8787', changeOrigin: true },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
