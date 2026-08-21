import { expect, test } from '@playwright/test';

import { STORIES } from '../src/stories/catalogue';

/**
 * The screenshot tier.
 *
 * Every story in the catalogue gets a baseline image — the last link in the
 * chain the design system is held to:
 *
 * ```
 *   widget  →  story  →  DOM test  →  screenshot test
 * ```
 *
 * There is no per-story code here on purpose. A widget is only finished when it
 * has a story, and having a story is what produces the baseline; a developer
 * cannot add a widget and forget the visual coverage, because there is no list
 * to forget to update.
 *
 * These run in a real browser rather than jsdom because the questions they
 * answer — is the chart legible, does the dark theme have contrast, does a long
 * service name overflow its card — have no meaning without layout.
 */

for (const story of STORIES) {
  test(`${story.id} — ${story.name}`, async ({ page }) => {
    await page.goto(`/?story=${story.id}`);

    // Set after two animation frames, so React has committed and painted.
    await page.waitForSelector('body[data-ready="true"]');

    // A chart needs one more step: it measures its container in an effect and
    // only then draws. Two frames is enough on a fast machine and not enough in
    // an emulated container, which is precisely the kind of race that makes a
    // visual suite flaky until someone deletes it.
    if (story.category === 'chart') {
      await page.waitForSelector('#story svg');
    }

    // An unknown story id renders an error rather than nothing: a blank
    // screenshot would happily match a blank baseline for ever.
    await expect(page.locator('[data-error]')).toHaveCount(0);

    await expect(page.locator('#story')).toHaveScreenshot(`${story.id}.png`);
  });
}

test('the catalogue is not empty', () => {
  // Guards the loop above: zero stories would mean zero tests and a green suite
  // that proves nothing.
  expect(STORIES.length).toBeGreaterThan(10);
});
