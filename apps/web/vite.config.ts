import { setTimeout as delay } from 'node:timers/promises';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Keep isolated development runs on their own API, including the SSE stream.
const API_TARGET = `http://127.0.0.1:${Number(process.env.T3ORCHESTRA_PORT ?? 4417)}`;

// Vite can serve the page before the API has opened its socket. Share one
// bounded readiness check across the first requests. Never replay a user request.
let startup: Promise<void> | undefined;
async function waitForApi() {
  const signal = AbortSignal.timeout(5000);
  while (!signal.aborted) {
    try {
      await fetch(`${API_TARGET}/api/health`, { method: 'HEAD', redirect: 'manual', signal });
      return;
    } catch (err) {
      // After startup, or on any other error, let the proxy report the failure.
      if ((err as { cause?: NodeJS.ErrnoException }).cause?.code !== 'ECONNREFUSED') return;
      await delay(100);
    }
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    port: Number(process.env.T3ORCHESTRA_WEB_PORT ?? 5173),
    strictPort: true,
    proxy: {
      '/api': {
        target: API_TARGET,
        bypass: () => startup ??= waitForApi(),
        // The API checks the loopback host and its own port.
        changeOrigin: true,
        configure(proxy) {
          // Keep SSE unbuffered: no compression negotiation, and flush headers immediately.
          proxy.on('proxyReq', (proxyReq, req) => {
            if (req.url?.startsWith('/api/stream')) proxyReq.setHeader('accept-encoding', 'identity');
          });
          // When the server dies mid-response (e.g. a --watch restart), the proxy leaves the browser's
          // side open forever, so the SSE stream goes silent and EventSource never reconnects. Cut it.
          proxy.on('proxyRes', (proxyRes, _req, res) => {
            proxyRes.on('close', () => {
              if (!proxyRes.complete) res.destroy();
            });
          });
        },
      },
    },
  },
  preview: {
    port: 5173,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    // Served from localhost by the T3 Orchestra server; a large vendor chunk is fine.
    chunkSizeWarningLimit: 1000,
  },
});
