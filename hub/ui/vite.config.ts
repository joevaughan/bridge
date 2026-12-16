import { defineConfig } from 'vitest/config';

// Static build for the hub to serve at `/`. Everything is emitted as files under
// dist/assets (no data: URIs, no inline scripts or styles) so the page runs under
// the hub's strict Content-Security-Policy.
export default defineConfig({
  base: '/',
  oxc: {
    jsx: { runtime: 'automatic', importSource: 'preact' },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    // `npm run dev` proxies the API to a running hub or to dev/mock-hub.mjs.
    proxy: { '/api': process.env.HUB_URL ?? 'http://localhost:8790' },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
