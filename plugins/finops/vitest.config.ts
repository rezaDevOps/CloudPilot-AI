import { defineConfig } from 'vitest/config';

/**
 * Excludes the type-only port declarations from coverage.
 *
 * `application/ports.ts` declares interfaces exclusively and compiles to an
 * empty module, so V8 counts every line as uncovered no matter what the tests
 * do. The contracts are exercised wherever an adapter implements them.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts', 'src/**/*.test.ts', 'src/application/ports.ts'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
