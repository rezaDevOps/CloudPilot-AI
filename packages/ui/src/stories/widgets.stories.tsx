import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactElement } from 'react';

import { ThemeProvider } from '../theme/theme-provider.js';
import { WidgetRenderer } from '../widget-renderer.js';
import { STORIES, type WidgetStory } from './catalogue.js';

/**
 * CSF over the catalogue.
 *
 * Storybook needs one named export per story, so the catalogue is projected into
 * exports rather than restated. A story added to `catalogue.ts` appears here, in
 * the jsdom suite and in the screenshot suite at once — which is the property
 * that makes "every widget has a story" true rather than aspirational.
 */

function StoryFrame({ story }: { readonly story: WidgetStory }): ReactElement {
  return (
    <ThemeProvider theme={story.theme} className="bg-surface text-text font-sans p-6">
      <div style={{ width: `${String(story.width)}px` }}>
        <WidgetRenderer widget={story.widget} chartWidth={story.width - 32} />
      </div>
    </ThemeProvider>
  );
}

const meta: Meta<typeof StoryFrame> = {
  title: 'Widgets',
  component: StoryFrame,
};

export default meta;

type Story = StoryObj<typeof StoryFrame>;

function storyFor(id: string): Story {
  const entry = STORIES.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error(`Unknown story: ${id}`);

  return { name: entry.name, args: { story: entry } };
}

export const MetricNegative: Story = storyFor('metric-negative');
export const MetricPositive: Story = storyFor('metric-positive');
export const MetricFlat: Story = storyFor('metric-flat');
export const MetricDark: Story = storyFor('metric-dark');
export const MetricLoading: Story = storyFor('metric-loading');
export const MetricError: Story = storyFor('metric-error');
export const MetricEmpty: Story = storyFor('metric-empty');
export const TableReady: Story = storyFor('table-ready');
export const TableEmpty: Story = storyFor('table-empty');
export const TableDark: Story = storyFor('table-dark');
export const ChartLine: Story = storyFor('chart-line');
export const ChartBar: Story = storyFor('chart-bar');
export const ChartSparkline: Story = storyFor('chart-sparkline');
export const ChartDark: Story = storyFor('chart-dark');
export const NarrativeReady: Story = storyFor('narrative-ready');
export const NarrativeMarkupLikeText: Story = storyFor('narrative-markup-like-text');
export const DocumentReady: Story = storyFor('document-ready');
export const TimelineReady: Story = storyFor('timeline-ready');
