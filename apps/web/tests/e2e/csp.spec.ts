import { expect, test } from '@playwright/test';

/**
 * The Content-Security-Policy, checked where it is actually enforced.
 *
 * A header that is present but wrong is worse than one that is absent: it looks
 * like protection and it breaks the page. These run in a real browser because a
 * `curl` of the header proves only that a string was set.
 */

test('the page hydrates under the policy', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(String(error)));

  // `domcontentloaded`, not `networkidle`: the dev server holds an HMR socket
  // open, so the network never goes idle and the wait would time out for a
  // reason that has nothing to do with the policy.
  await page.goto('/dashboard');
  await page.waitForLoadState('load');

  // Widgets present in the DOM after hydration, and nothing refused to execute.
  await expect(page.getByLabel('Weekly Cost')).toBeVisible();
  expect(problems.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});

test('every response carries the security headers', async ({ page }) => {
  const response = await page.request.get('/dashboard');
  const headers = response.headers();

  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['permissions-policy']).toContain('camera=()');
  expect(headers['cache-control']).toBe('no-store');
});

test('the policy denies framing, foreign origins and object embedding', async ({ page }) => {
  const response = await page.request.get('/dashboard');
  const csp = response.headers()['content-security-policy'] ?? '';

  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  // The one that matters most here: the browser cannot reach AWS or Bedrock
  // even if something in it tried.
  expect(csp).toContain("connect-src 'self'");
});

test('script-src uses a nonce rather than unsafe-inline', async ({ page }) => {
  const response = await page.request.get('/dashboard');
  const csp = response.headers()['content-security-policy'] ?? '';

  expect(csp).toMatch(/script-src [^;]*'nonce-[a-f0-9]+'/);
  expect(csp).not.toMatch(/script-src [^;]*'unsafe-inline'/);
  expect(csp).not.toContain('unsafe-eval');
});

test('the nonce differs per response', async ({ page }) => {
  // A fixed nonce is no better than unsafe-inline: an injection could simply
  // read it from the header and reuse it.
  const first = (await page.request.get('/dashboard')).headers()['content-security-policy'] ?? '';
  const second = (await page.request.get('/dashboard')).headers()['content-security-policy'] ?? '';

  expect(first).not.toBe(second);
});

test('the API carries the same headers as the pages', async ({ page }) => {
  const response = await page.request.get('/api/reports/weekly?days=7&includeSummary=false');

  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['content-security-policy']).toContain("default-src 'self'");
});
