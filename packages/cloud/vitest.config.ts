import { defineConfig } from 'vitest/config';

/**
 * Coverage excludes the type-only contract modules.
 *
 * `cost/types.ts` and `cost/gateway.ts` declare interfaces exclusively and
 * compile to an empty ES module, so V8 reports every line as uncovered no
 * matter what the tests do. Including them would make the number measure "how
 * much of this package is types" rather than "how much behaviour is tested" —
 * and this package is *deliberately* almost all types.
 *
 * The runtime surface that does exist — provider ids and the neutral
 * vocabulary schemas — is tested directly.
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
      exclude: ['src/**/index.ts', 'src/**/*.test.ts', 'src/cost/types.ts', 'src/cost/gateway.ts'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
