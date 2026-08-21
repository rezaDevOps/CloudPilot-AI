import { defineConfig } from 'vitest/config';

/**
 * Server-side tests for the BFF.
 *
 * Node, not jsdom: everything worth testing here runs on the server —
 * authentication, tenant resolution, slot resolution and what does *not* reach
 * the browser. The rendering half is already covered by `@cloudpilot/ui`, and
 * the assembled page by the Playwright suite.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/server/**/*.ts'],
      exclude: ['src/server/composition/prompts.ts'],
      thresholds: { statements: 80, branches: 75, functions: 80, lines: 80 },
    },
  },
});
