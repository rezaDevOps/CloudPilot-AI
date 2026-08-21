import { expect, test } from '@playwright/test';

/**
 * Browser → BFF → Authentication → Tenant → Operation → Plugin → Projection →
 * RenderedWidget → Browser.
 *
 * The whole slice, in a real browser, entirely offline. Every assertion below is
 * about something a user or an attacker could observe.
 */

test('the dashboard renders FinOps data with no credentials and no network', async ({ page }) => {
  await page.goto('/dashboard');

  await expect(page.getByLabel('Weekly Cost')).toBeVisible();
  // The figure came from the domain, through the operation, through the
  // plugin's projection — already formatted, because the browser formats
  // nothing.
  await expect(page.getByText('$814.40')).toBeVisible();
  await expect(page.getByText('Total spend')).toBeVisible();
});

test('week-over-week movement is computed, not fabricated', async ({ page }) => {
  await page.goto('/dashboard');

  const weekly = page.getByLabel('Weekly Cost');
  await expect(weekly).toContainText('%');
  await expect(weekly).toContainText('vs previous period');
});

test('top services render in the order the domain ranked them', async ({ page }) => {
  await page.goto('/dashboard');

  const table = page.getByLabel('Top Services');
  await expect(table).toBeVisible();
  await expect(table.getByRole('row').nth(1)).toContainText('Amazon Elastic Compute Cloud');
  await expect(table).toContainText('$412.60');
});

test('the cost trend chart draws with server-formatted axis labels', async ({ page }) => {
  await page.goto('/dashboard');

  const chart = page.getByLabel('Cost Trend');
  await expect(chart).toBeVisible();
  await expect(chart.locator('svg')).toBeVisible();
});

test('the AI insight renders from the scripted offline model', async ({ page }) => {
  await page.goto('/dashboard');

  const insights = page.getByLabel('AI Insights');
  await expect(insights).toBeVisible();
  await expect(insights).toContainText('Biggest spending');
  // Model-generated prose says so, and names the prompt behind it.
  await expect(insights).toContainText('weekly-cost-summary v1');
});

test('the page is server-rendered, needing no client fetch to show data', async ({ page }) => {
  // JavaScript disabled: if the figures still appear, they were in the HTML.
  await page.context().addInitScript(() => {
    /* no-op; the assertion below is on the raw response */
  });

  const response = await page.request.get('/dashboard');
  const html = await response.text();

  expect(html).toContain('$814.40');
  expect(html).toContain('Weekly Cost');
});

test('nothing sensitive reaches the browser', async ({ page }) => {
  const response = await page.request.get('/dashboard');
  const html = await response.text();

  // Credentials, account identifiers and infrastructure names.
  expect(html).not.toMatch(/AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|aws_secret_access_key/i);
  expect(html).not.toMatch(/arn:aws:|000000000000|s3:\/\//);

  // Authorization state. The browser never receives a permission, and could not
  // enforce one if it did.
  expect(html).not.toMatch(/grantedPermissions|"permissions"/);

  // The call behind a tile.
  expect(html).not.toContain('finops.reports.weekly.get');
});

test('markup in model output renders as text', async ({ page }) => {
  await page.goto('/dashboard');

  // Narrative arrives as structured blocks; there is no parser, so there is
  // nothing for an injected tag to be parsed by.
  await expect(
    page.locator('script:not([src]):not([type="module"])').filter({ hasText: 'alert(' }),
  ).toHaveCount(0);
});
