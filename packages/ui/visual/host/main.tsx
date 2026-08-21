import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { STORIES } from '../../src/stories/catalogue.js';
import '../../src/styles.css';
import { ThemeProvider } from '../../src/theme/theme-provider.js';
import { WidgetRenderer } from '../../src/widget-renderer.js';

/**
 * The story host.
 *
 * Renders exactly one story, named by `?story=<id>`, on a neutral backdrop at
 * the width the story declares. Playwright drives it; a human can open it too.
 *
 * Everything here exists to make a screenshot reproducible:
 *
 * - **One story per page.** Neighbours cannot shift a card by a pixel, and a
 *   failing diff points at exactly one story.
 * - **A declared width**, so the baseline does not depend on the viewport.
 * - **`data-motion="off"`**, which `styles.css` turns into zero-duration
 *   animations. A skeleton mid-pulse is a different image every run.
 * - **`data-ready`**, set after paint, so Playwright never captures a chart
 *   that has not finished laying out its axes.
 */

const params = new URLSearchParams(globalThis.location.search);
const requested = params.get('story');
const story = STORIES.find((entry) => entry.id === requested);

const container = document.querySelector('#root');
if (container === null) throw new Error('missing #root');

if (story === undefined) {
  // A typo in a story id must fail loudly. Rendering nothing would produce a
  // blank screenshot, and a blank baseline would compare equal for ever.
  container.textContent = `Unknown story: ${requested ?? '(none)'}`;
  container.setAttribute('data-error', 'true');
} else {
  createRoot(container).render(
    <StrictMode>
      <ThemeProvider theme={story.theme} className="bg-surface text-text font-sans p-6">
        <div id="story" style={{ width: `${String(story.width)}px` }}>
          <WidgetRenderer widget={story.widget} chartWidth={story.width - 32} />
        </div>
      </ThemeProvider>
    </StrictMode>,
  );

  // Fonts first, then two frames: one for React to commit, one for a chart to
  // measure and draw.
  //
  // Font readiness is not decoration. Before the face is loaded the browser
  // paints with a fallback whose metrics differ, so a screenshot taken in that
  // window differs from one taken after — which showed up as an intermittent
  // pixel diff on a *static* tile whenever the machine was busy enough to delay
  // font loading past first paint.
  void document.fonts.ready.then(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.body.setAttribute('data-ready', 'true');
      });
    });
  });
}
