import { defineConfig, type UserConfig } from 'vitest/config';

/**
 * Shared Vitest preset for platform library packages.
 *
 * Coverage thresholds are set high deliberately. `packages/shared` and
 * `packages/kernel` hold money arithmetic, retry logic and port contracts —
 * code where an untested branch is a production incident rather than a bug.
 * Packages with genuinely lower-risk surface may override locally, but the
 * default is strict so the exception has to be argued for.
 */
export function libraryConfig(overrides: UserConfig = {}): UserConfig {
  return defineConfig({
    test: {
      environment: 'node',
      globals: false,
      include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
      restoreMocks: true,
      unstubEnvs: true,
      coverage: {
        provider: 'v8',
        reporter: ['text', 'lcov'],
        include: ['src/**/*.ts'],
        exclude: ['src/**/index.ts', 'src/**/*.test.ts', 'src/**/types.ts'],
        thresholds: {
          statements: 90,
          branches: 85,
          functions: 90,
          lines: 90,
        },
      },
    },
    ...overrides,
  }) as UserConfig;
}
