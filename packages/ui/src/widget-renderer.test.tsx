import { cleanup, render, screen, within } from '@testing-library/react';
import type { RenderedWidget } from '@cloudpilot/types';
import { afterEach, describe, expect, it } from 'vitest';

import { STORIES, STORY_CATEGORIES } from './stories/catalogue.js';
import { ThemeProvider } from './theme/theme-provider.js';
import { WidgetGrid } from './widget-grid.js';
import { WidgetRenderer } from './widget-renderer.js';

/**
 * Structural tests, in jsdom, on every machine.
 *
 * They answer "is the right thing on screen and is it wired correctly", which is
 * cheap and deterministic. "Does it *look* right" is a different question with a
 * different answer — `visual/screenshots.spec.ts`, in a real browser.
 *
 * The catalogue drives both, so a story added for one is covered by the other.
 */

// Testing Library registers its own cleanup only when Vitest globals are on,
// and they are off here. Without this every render accumulates in the document
// and queries start matching a previous test's DOM.
afterEach(cleanup);

/** Charts need a width; jsdom has no layout, so a measured container is 0px. */
const CHART_WIDTH = 480;

function renderStory(id: string) {
  const story = STORIES.find((entry) => entry.id === id);
  if (story === undefined) throw new Error(`no story ${id}`);

  return render(
    <ThemeProvider theme={story.theme}>
      <WidgetRenderer widget={story.widget} chartWidth={CHART_WIDTH} />
    </ThemeProvider>,
  );
}

describe('every story renders', () => {
  it.each(STORIES.map((story) => [story.id, story.name]))('%s — %s', (id) => {
    const { container } = renderStory(id);

    // A story that renders nothing would pass every more specific assertion
    // below by vacuity.
    expect(container.querySelector('section')).not.toBeNull();
  });

  it('covers every category the contract defines', () => {
    // A category with no story has no DOM test and no pixel baseline, which is
    // exactly how a widget category rots.
    expect([...STORY_CATEGORIES].sort()).toEqual([
      'chart',
      'document',
      'metric',
      'narrative',
      'table',
      'timeline',
    ]);
  });

  it('gives every story a unique id, since the id names a baseline file', () => {
    const ids = STORIES.map((story) => story.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('status decides the surface, and the host decides the status', () => {
  it('shows the loading skeleton', () => {
    renderStory('metric-loading');
    expect(screen.getByRole('status')).toHaveProperty('ariaBusy', 'true');
  });

  it('shows the failure surface with the server-authored message', () => {
    renderStory('metric-error');

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Cost data could not be loaded');
  });

  it('never shows an error code or a stack, only prose', () => {
    // A widget is a surface a customer sees. Detail belongs in the logs, joined
    // by the correlation id.
    render(
      <WidgetRenderer
        widget={{
          ...(STORIES.find((s) => s.id === 'metric-error')?.widget as RenderedWidget),
          message: 'The upstream service is unavailable.',
        }}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toMatch(/INFRASTRUCTURE|at .*\.ts:\d+|Error:/);
  });

  it('shows the empty surface', () => {
    const { container } = renderStory('metric-empty');
    expect(container.querySelector('[data-state="empty"]')).not.toBeNull();
  });

  it('renders the failure surface rather than throwing when ready has no content', () => {
    // Rejected server-side by `renderedWidgetSchema`; one malformed payload must
    // not blank a whole dashboard.
    const story = STORIES.find((entry) => entry.id === 'metric-negative');
    const widget: RenderedWidget = { ...story!.widget, status: 'ready' };
    const { content: _dropped, ...withoutContent } = widget;

    expect(() => {
      render(<WidgetRenderer widget={withoutContent as RenderedWidget} />);
    }).not.toThrow();

    expect(screen.getByRole('alert').textContent).toContain('Unavailable');
  });
});

describe('content chooses its own renderer', () => {
  it('paints the metric value exactly as received, formatting nothing', () => {
    renderStory('metric-negative');

    expect(screen.getByText('$814.40')).not.toBeNull();
    expect(screen.getByText('+26.4%')).not.toBeNull();
  });

  it('colours a delta by sentiment, not by direction', () => {
    // Both stories point the arrow up. Only the plugin knows that rising cost is
    // bad news and rising savings is good news.
    const negative = renderStory('metric-negative');
    const negativeDelta = negative.container.querySelector('.text-negative');
    cleanup();

    const positive = renderStory('metric-positive');
    const positiveDelta = positive.container.querySelector('.text-positive');

    expect(negativeDelta?.textContent).toContain('▲');
    expect(positiveDelta?.textContent).toContain('▲');
  });

  it('renders table rows in the order they arrived, adding no sort', () => {
    renderStory('table-ready');

    const rows = screen.getAllByRole('row').slice(1);
    const services = rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent);

    expect(services).toEqual(['Amazon EC2', 'Amazon RDS', 'Amazon S3', '9 other services']);
  });

  it('shows the empty surface for a table with no rows', () => {
    const { container } = renderStory('table-empty');
    expect(container.querySelector('[data-state="empty"]')).not.toBeNull();
  });

  it('draws a chart with the axis labels the server supplied', () => {
    const { container } = renderStory('chart-line');

    expect(container.querySelector('svg')).not.toBeNull();
    // `$100`, not `100` — the browser never formatted it.
    expect(container.textContent).toContain('$100');
  });

  it('omits the value axis when no ticks were supplied', () => {
    const { container } = renderStory('chart-sparkline');

    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('$100');
  });

  it('lists timeline events with their server-formatted timestamps', () => {
    renderStory('timeline-ready');

    expect(screen.getByText('4 Aug, 11:42')).not.toBeNull();
    // No "3 minutes ago" computed from the browser clock, which drifts and would
    // render differently on every screenshot run.
    expect(screen.queryByText(/ago$/)).toBeNull();
  });

  it('renders a document with its server-supplied download link', () => {
    renderStory('document-ready');

    const link = screen.getByRole('link', { name: 'Markdown' });
    expect(link.getAttribute('href')).toBe('/reports/weekly.md');
  });
});

describe('narrative is text, never markup', () => {
  it('renders angle brackets from model output as visible text', () => {
    // The defence against an LLM's output reaching the DOM as markup: there is
    // no parser, so there is nothing to escape.
    const { container } = renderStory('narrative-markup-like-text');

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });

  it('shows attribution when the server sent it', () => {
    renderStory('narrative-ready');
    expect(screen.getByText(/weekly-cost-summary v1/)).not.toBeNull();
  });
});

describe('the grid renders what it is given', () => {
  it('preserves the order the host resolved', () => {
    const widgets = ['metric-negative', 'table-ready', 'timeline-ready'].map((id) => {
      const story = STORIES.find((entry) => entry.id === id);
      return { ...story!.widget, descriptor: { ...story!.widget.descriptor, id } };
    });

    const { container } = render(<WidgetGrid slot={{ widgets }} chartWidth={CHART_WIDTH} />);

    const rendered = [...container.querySelectorAll('[data-testid^="widget-"]')].map((node) =>
      node.getAttribute('data-testid'),
    );

    expect(rendered).toEqual([
      'widget-metric-negative',
      'widget-table-ready',
      'widget-timeline-ready',
    ]);
  });

  it('spans each widget by the layout the host chose', () => {
    const story = STORIES.find((entry) => entry.id === 'metric-negative');
    const { container } = render(
      <WidgetGrid slot={{ widgets: [{ ...story!.widget, layout: 'full' }] }} />,
    );

    expect(container.querySelector('.col-span-12')).not.toBeNull();
  });

  it('renders an empty slot without complaint', () => {
    const { container } = render(<WidgetGrid slot={{ widgets: [] }} />);
    expect(container.querySelectorAll('[data-testid^="widget-"]')).toHaveLength(0);
  });
});

describe('the theme is applied, never chosen', () => {
  it('marks the tree with the theme it was given', () => {
    const { container } = render(
      <ThemeProvider theme="dark">
        <span>x</span>
      </ThemeProvider>,
    );

    expect(container.querySelector('[data-theme="dark"]')).not.toBeNull();
  });

  it('does not consult the browser preference', () => {
    // `matchMedia` is undefined in jsdom by default. A component reading
    // `prefers-color-scheme` would throw here — which is the point of the test.
    expect(() => {
      render(
        <ThemeProvider theme="light">
          <WidgetRenderer
            widget={STORIES.find((s) => s.id === 'metric-negative')!.widget}
            chartWidth={CHART_WIDTH}
          />
        </ThemeProvider>,
      );
    }).not.toThrow();

    expect(globalThis.matchMedia).toBeUndefined();
  });
});
