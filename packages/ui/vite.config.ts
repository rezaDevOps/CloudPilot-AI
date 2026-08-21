import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Serves the story host for the visual suite.
 *
 * Only ever used by `pnpm test:visual` and by a human opening the host locally.
 * The published package is built by `tsc`; nothing here ships.
 */
export default defineConfig({
  root: 'visual/host',
  plugins: [react(), tailwind()],
  // Bound to 127.0.0.1 explicitly: Vite's default resolves to ::1 on macOS,
  // and Playwright's readiness probe uses the IPv4 address.
  server: { host: '127.0.0.1', port: 5199, strictPort: true },
  preview: { host: '127.0.0.1', port: 5199, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true },
});
