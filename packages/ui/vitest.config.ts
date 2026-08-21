import { defineConfig } from 'vitest/config';

/**
 * Component tests run in jsdom, hermetically, on every machine.
 *
 * They assert structure and behaviour: that each story renders, that a status
 * produces the right surface, that nothing here decides anything. Pixels are a
 * separate tier — `pnpm test:visual` drives a real browser, because only a real
 * browser can tell you a chart is legible.
 */
export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/**/*.test.{ts,tsx}'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/index.ts', 'src/**/*.test.{ts,tsx}', 'src/stories/**'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
