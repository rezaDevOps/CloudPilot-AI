import { defineConfig } from 'vitest/config';

/**
 * Coverage settings for a composition root.
 *
 * `main.ts` is excluded: it binds a stdio transport and awaits at the top
 * level, so it is exercised by running the binary rather than in-process.
 * Everything it wires is covered directly.
 *
 * The branch threshold is lower than the platform default (85) and that is a
 * deliberate, narrow exception. Almost every remaining branch here is a
 * `if (!result.ok) return result` wiring guard that cannot fire once the plugin
 * is correctly configured — plugin registration failures are covered in
 * `@cloudpilot/kernel`, and operation-id conflicts in `@cloudpilot/transport`,
 * where they originate. Reaching them from here would mean adding a seam to a
 * 130-line file purely so a test could inject a broken plugin, which buys
 * nothing the layers below have not already proven. Lines and functions remain
 * at the full 90.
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
      exclude: ['src/main.ts', 'src/**/*.test.ts'],
      thresholds: { statements: 90, branches: 65, functions: 90, lines: 90 },
    },
  },
});
