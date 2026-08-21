import { defineConfig } from 'vitest/config';

/**
 * Excludes the barrel entry points from coverage.
 *
 * `src/node.ts` and `src/index.ts` are re-export lists with no behaviour; V8
 * counts their lines as uncovered regardless of what the tests do, which would
 * make the number measure how many barrels exist rather than how much is tested.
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
      exclude: ['src/index.ts', 'src/node.ts', 'src/**/*.test.ts'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
