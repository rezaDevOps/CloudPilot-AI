import { defineConfig } from 'vitest/config';

/**
 * The kernel overrides the shared preset's coverage excludes.
 *
 * Most of this package is interface declarations that compile to an empty ES
 * module. V8 reports every line of such a file as uncovered regardless of what
 * the tests do, because there is no executable code to cover — including them
 * would make the coverage number measure "how much of this package is types"
 * rather than "how much behaviour is tested".
 *
 * The contracts are exercised wherever an adapter implements them, and the port
 * token constants — which *are* runtime values, and are public contract — are
 * asserted directly in `src/ports/tokens.test.ts`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.test.ts'],
    restoreMocks: true,
    unstubEnvs: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/index.ts',
        'src/**/*.test.ts',
        // Type-only contract modules — no runtime code exists to cover.
        'src/plugin/manifest.ts',
        'src/plugin/definition.ts',
        'src/plugin/context.ts',
        'src/plugin/agent.ts',
        'src/ports/common.ts',
        // Test infrastructure, exercised by every suite that uses it.
        'src/testing/**',
      ],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 90,
        lines: 90,
      },
    },
  },
});
