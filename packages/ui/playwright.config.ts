import { defineConfig, devices } from '@playwright/test';

/**
 * Visual regression.
 *
 * A screenshot suite is only worth having if a diff means "someone changed the
 * design". Every other source of variance is therefore pinned, not merely
 * hoped about:
 *
 * - **The browser** is Playwright's bundled Chromium, and `@playwright/test` is
 *   pinned to an exact version in `package.json`. The earlier `channel:
 *   'chrome'` used whatever Google Chrome the machine had, which auto-updates —
 *   a browser that silently changes under a pixel baseline is not a baseline.
 *   Upgrading Playwright is now a deliberate act that regenerates baselines.
 * - **The platform**: font rasterisation differs between macOS and Linux on
 *   nearly every glyph, so `{platform}` keeps one set per OS. CI is the
 *   authority and runs the Linux set inside a pinned container image
 *   (`mcr.microsoft.com/playwright:v1.62.1-noble`) so the fonts and system
 *   libraries are fixed too — `ubuntu-latest` is a moving target and would
 *   rebase the baseline every time GitHub refreshed the image.
 * - **Locale, timezone and colour scheme** are fixed, because font fallback and
 *   form-control rendering follow them.
 * - **Rendering flags** disable subpixel antialiasing, hinting and colour
 *   management, the three things that make an otherwise identical page render
 *   differently on two machines.
 *
 * Regenerate with `pnpm test:visual:update` (host) or `pnpm test:visual:linux`
 * (the CI image). Never regenerate to make a red build green without reading
 * the diff: a baseline update is the answer "yes, that change was intended".
 */
export default defineConfig({
  testDir: './visual',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: process.env['CI'] !== undefined,
  // A screenshot comparison is deterministic by construction; a retry would
  // only hide a race in the story host, which is exactly what `data-ready` is
  // there to remove.
  retries: 0,
  // Bounded rather than "one per core". The Linux baselines are produced inside
  // an emulated amd64 container on an arm64 host, where saturating every core
  // starves each worker enough to hit the test timeout — and a suite whose
  // result depends on how busy the machine is is not a deterministic suite.
  workers: 4,
  timeout: 60_000,
  reporter: process.env['CI'] === undefined ? 'list' : [['list'], ['html', { open: 'never' }]],

  snapshotPathTemplate: '{testDir}/__screenshots__/{arg}-{platform}{ext}',

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // Overrides `devices` — that preset selects the Chrome channel, which
        // is the drift this configuration exists to remove.
        channel: undefined,
        launchOptions: {
          args: [
            '--disable-lcd-text',
            '--font-render-hinting=none',
            '--force-color-profile=srgb',
            '--hide-scrollbars',
          ],
        },
      },
    },
  ],

  use: {
    baseURL: 'http://127.0.0.1:5199',
    viewport: { width: 900, height: 700 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    trace: 'off',
  },

  expect: {
    toHaveScreenshot: {
      // Zero tolerance by default would fail on a single antialiased pixel;
      // this is small enough that any real layout change — thousands of pixels —
      // still fails loudly.
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
    },
  },

  // A *built* bundle served statically, not the dev server. The dev server
  // transforms modules on first request and injects an HMR client, so the first
  // page load of a run does more work than the rest — which under a slow or
  // emulated CPU is the difference between a story being ready in 200ms and
  // exceeding the test timeout. Building once removes that variance and makes
  // every story load identical work.
  webServer: {
    command: 'pnpm exec vite build && pnpm exec vite preview --port 5199 --strictPort',
    url: 'http://127.0.0.1:5199',
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
