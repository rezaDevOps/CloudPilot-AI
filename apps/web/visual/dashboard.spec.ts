import { expect, test } from '@playwright/test';

/**
 * The real dashboard, photographed in the three states it must handle.
 *
 * Not the story host: these render the production route, through the production
 * BFF, from the same `RenderedWidget` contracts a deployment serves. The widget
 * catalogue in `@cloudpilot/ui` covers each tile in isolation; this covers what
 * a person actually sees.
 *
 * Each state is produced by configuration the composition root reads, never by a
 * query parameter — a dashboard whose contents a caller could choose from the
 * URL would be a dashboard where authorization happened in the browser.
 */

/**
 * Waits for everything that can still move.
 *
 * Fonts, because before a face loads the browser paints with fallback metrics
 * and a screenshot taken in that window differs from one taken after. Then the
 * chart, which Recharts cannot server-render and which therefore arrives on
 * hydration after measuring its container.
 */
async function settled(page: import('@playwright/test').Page): Promise<void> {
  await page.waitForLoadState('load');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

test.describe('authorized', () => {
  test('every widget the operator may see', async ({ page }) => {
    await page.goto('/dashboard');
    await settled(page);

    await expect(page.getByLabel('Weekly Cost')).toBeVisible();
    await expect(page.getByLabel('AI Insights')).toBeVisible();
    // Recharts cannot server-render, so the chart arrives on hydration. Waiting
    // for it is the same discipline `data-ready` enforces in the widget
    // catalogue: screenshot the settled page, never a frame on the way there.
    await expect(page.getByLabel('Cost Trend').locator('svg')).toBeVisible();

    await expect(page.locator('main')).toHaveScreenshot('dashboard-authorized.png');
  });
});

test.describe('restricted', () => {
  test.use({ baseURL: 'http://127.0.0.1:3101' });

  test('AI Insights is absent, not errored', async ({ page }) => {
    await page.goto('/dashboard');
    await settled(page);

    await expect(page.getByLabel('Weekly Cost')).toBeVisible();
    await expect(page.getByLabel('Cost Trend').locator('svg')).toBeVisible();
    // Absent. An errored tile would tell a viewer that the capability exists.
    await expect(page.getByLabel('AI Insights')).toHaveCount(0);

    const html = await (await page.request.get('/dashboard')).text();
    expect(html).not.toContain('AI Insights');
    expect(html).not.toContain('insights');

    await expect(page.locator('main')).toHaveScreenshot('dashboard-restricted.png');
  });
});

test.describe('one widget failed', () => {
  test.use({ baseURL: 'http://127.0.0.1:3102' });

  test('the rest of the dashboard keeps working', async ({ page }) => {
    await page.goto('/dashboard');
    await settled(page);

    // The trend widget queries a 30-day period, which this instance is
    // configured to fail. Its neighbours query 7 days and are unaffected.
    await expect(page.getByLabel('Weekly Cost')).toBeVisible();
    await expect(page.getByLabel('Top Services')).toBeVisible();
    await expect(page.getByLabel('Cost Trend')).toContainText('Unavailable');

    // Safe prose and a correlation id — nothing else.
    const html = await (await page.request.get('/dashboard')).text();
    expect(html).not.toMatch(/arn:aws|InfrastructureError|\bat .+\.(ts|js):\d+/);

    await expect(page.locator('main')).toHaveScreenshot('dashboard-widget-failed.png');
  });
});
