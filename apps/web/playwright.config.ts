import { defineConfig, devices } from '@playwright/test';

/**
 * The browser end of the vertical slice.
 *
 * Runs against the real application with the deterministic sample adapters — no
 * AWS credentials, no network, no Bedrock, no authentication vendor. Same pinned
 * Chromium and same container image as the design system's visual suite, for the
 * same reason: a browser that updates underneath a test is not a test.
 */
export default defineConfig({
  testDir: '.',
  testMatch: ['tests/e2e/**/*.spec.ts', 'visual/**/*.spec.ts'],
  fullyParallel: false,
  forbidOnly: process.env['CI'] !== undefined,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  reporter: process.env['CI'] === undefined ? 'list' : [['list'], ['html', { open: 'never' }]],

  // Baselines are per platform and the browser is pinned by the exact
  // `@playwright/test` version — the same arrangement M7 established for the
  // widget catalogue, reused rather than reinvented.
  snapshotPathTemplate: '{testDir}/visual/__screenshots__/{arg}-{platform}{ext}',

  expect: {
    // Generous, because three dev servers share a machine and the chart renders
    // only after hydration and a measurement pass. The condition is
    // deterministic — the chart always appears — so the only variable is how
    // busy the box is, and waiting is the correct response to that rather than
    // a retry, which would hide a genuine regression behind a second attempt.
    timeout: 20_000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
    },
  },

  use: {
    // The device preset first, so the explicit settings below win rather than
    // being silently overwritten by it.
    ...devices['Desktop Chrome'],
    channel: undefined,
    launchOptions: {
      args: [
        '--disable-lcd-text',
        '--font-render-hinting=none',
        '--force-color-profile=srgb',
        '--hide-scrollbars',
      ],
    },
    baseURL: 'http://127.0.0.1:3100',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    trace: 'off',
  },

  // Three instances of the **built** application, one per dashboard state.
  //
  // `node serve.mjs` runs `dist/server/server.js` — the same SSR handler, BFF,
  // composition root and security middleware a deployment runs. The dev server
  // is deliberately not used: it transforms modules on demand, which makes the
  // first page load of a run do more work than the rest, and it is not the thing
  // that ships.
  //
  // The three differ only in composition-root configuration, which is the only
  // place a state like "this viewer is restricted" may be decided. Configuration
  // stays offline — sample data, scripted model, local authentication — so the
  // suite needs no AWS credentials, no network and no auth vendor.
  webServer: [
    {
      command: 'node serve.mjs',
      url: 'http://127.0.0.1:3100/dashboard',
      env: { PORT: '3100' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'node serve.mjs',
      url: 'http://127.0.0.1:3101/dashboard',
      env: { PORT: '3101', CLOUDPILOT_DEV_ROLES: 'cost-reader' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'node serve.mjs',
      url: 'http://127.0.0.1:3102/dashboard',
      env: { PORT: '3102', CLOUDPILOT_DEV_FAIL_DAYS: '30' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
