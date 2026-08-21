import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The web application's build.
 *
 * The only Vite configuration in the repository outside the design system's
 * screenshot host. Everything framework-specific is confined here and to
 * `src/`, which is what keeps `packages/*` and `plugins/*` free of a web
 * framework.
 */
export default defineConfig({
  plugins: [tanstackStart(), react(), tailwind()],
  server: { host: '127.0.0.1', port: 3000, strictPort: true },
});
