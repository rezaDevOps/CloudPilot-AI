import type { ChartSeries, ChartView } from '@cloudpilot/types';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { TONE_STROKE } from '../theme/tokens.js';

/**
 * A chart drawn from series the server shaped.
 *
 * Two details carry most of the weight of the "browser decides nothing" rule:
 *
 * - **Axis ticks are supplied, not computed.** `yTicks` arrives with both the
 *   position and the text, so a currency axis reads `$400` without this package
 *   knowing what a currency is. An empty tick list means "no value axis", which
 *   is what a sparkline wants.
 * - **Tooltips show `point.label`**, the string the server formatted, rather
 *   than the raw `y` used to place the mark.
 *
 * Animation is off everywhere. A dashboard gains nothing from it, and an
 * animated chart makes a pixel comparison a coin toss.
 */
export interface ChartWidgetProps {
  readonly view: ChartView;
  /** Pixel height, chosen from the layout. Recharts requires a number. */
  readonly height: number;
  /**
   * Fixed width, instead of measuring the container.
   *
   * Supplied by tests and by the screenshot harness, where a measured width is
   * either zero (jsdom has no layout) or dependent on the viewport. Omitted in
   * an application, where the chart should fill its card.
   */
  readonly width?: number | undefined;
}

export function ChartWidget({ view, height, width }: ChartWidgetProps): ReactElement {
  if (width !== undefined) return buildChart(view, { width, height });

  return <MeasuredChart view={view} height={height} />;
}

/**
 * A chart sized from its own container.
 *
 * Recharts ships `ResponsiveContainer` for this, and it measured zero here —
 * inside a flex card its observer never reported a width, so the chart rendered
 * as an empty box. A full-page screenshot caught it; no jsdom test could, because
 * jsdom has no layout to measure in the first place.
 *
 * Measuring directly is a handful of lines and removes the dependency on another
 * component's observer behaviour entirely. The height is reserved before the
 * first measurement, so the card does not resize under the reader when the chart
 * appears — and since Recharts cannot server-render at all, a chart was always
 * going to arrive on hydration.
 */
function MeasuredChart({
  view,
  height,
}: {
  readonly view: ChartView;
  readonly height: number;
}): ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(0);

  useEffect(() => {
    const element = container.current;
    if (element === null) return undefined;

    const measure = (): void => {
      setWidth(element.clientWidth);
    };

    measure();

    // Guarded: jsdom has no `ResizeObserver`, and a design system that threw
    // there would be untestable outside a browser. A single measurement is
    // still correct for a container that never resizes.
    if (typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={container} style={{ width: '100%', height }}>
      {width > 0 && buildChart(view, { width, height })}
    </div>
  );
}

function buildChart(
  view: ChartView,
  dimensions: { readonly width?: number; readonly height?: number },
): ReactElement {
  // Recharts takes one flat row per x value, with a column per series, so the
  // series-major view model is pivoted here. The pivot is a rendering detail of
  // this library, not something a plugin should have to know.
  const rows = pivot(view.series);
  const tickLabels = new Map(view.yTicks.map((tick) => [tick.value, tick.label]));

  const axes = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke="var(--cp-border)" vertical={false} />
      <XAxis
        dataKey="x"
        tick={{ fontSize: 11, fill: 'var(--cp-text-subtle)' }}
        stroke="var(--cp-border-strong)"
        {...(view.xAxisLabel === undefined
          ? {}
          : { label: { value: view.xAxisLabel, position: 'insideBottom', fontSize: 11 } })}
      />
      {view.yTicks.length > 0 && (
        <YAxis
          width={56}
          ticks={view.yTicks.map((tick) => tick.value)}
          domain={[
            Math.min(...view.yTicks.map((tick) => tick.value)),
            Math.max(...view.yTicks.map((tick) => tick.value)),
          ]}
          // A lookup of a label the server sent, not a computation.
          tickFormatter={(value: number) => tickLabels.get(value) ?? ''}
          tick={{ fontSize: 11, fill: 'var(--cp-text-subtle)' }}
          stroke="var(--cp-border-strong)"
        />
      )}
      <Tooltip content={<SeriesTooltip series={view.series} />} />
    </>
  );

  switch (view.kind) {
    case 'bar':
      return (
        <BarChart data={rows} {...dimensions} margin={CHART_MARGIN}>
          {axes}
          {view.series.map((series) => (
            <Bar
              key={series.id}
              dataKey={series.id}
              name={series.label}
              fill={TONE_STROKE[series.tone]}
              isAnimationActive={false}
              radius={[3, 3, 0, 0]}
            />
          ))}
        </BarChart>
      );

    case 'area':
      return (
        <AreaChart data={rows} {...dimensions} margin={CHART_MARGIN}>
          {axes}
          {view.series.map((series) => (
            <Area
              key={series.id}
              type="monotone"
              dataKey={series.id}
              name={series.label}
              stroke={TONE_STROKE[series.tone]}
              fill={TONE_STROKE[series.tone]}
              fillOpacity={0.15}
              strokeWidth={2}
              isAnimationActive={false}
            />
          ))}
        </AreaChart>
      );

    case 'line':
      return (
        <LineChart data={rows} {...dimensions} margin={CHART_MARGIN}>
          {axes}
          {view.series.map((series) => (
            <Line
              key={series.id}
              type="monotone"
              dataKey={series.id}
              name={series.label}
              stroke={TONE_STROKE[series.tone]}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      );
  }
}

const CHART_MARGIN = { top: 8, right: 8, bottom: 4, left: 0 };

/**
 * Series-major to row-major.
 *
 * X values are collected in first-seen order rather than sorted: the server
 * decided the order, and sorting `"2 Aug"` as a string would reorder it wrongly.
 * A series missing a point simply has no key for that row, which Recharts draws
 * as a gap — the honest rendering of missing data.
 */
function pivot(series: readonly ChartSeries[]): readonly Record<string, string | number>[] {
  const rows = new Map<string, Record<string, string | number>>();

  for (const entry of series) {
    for (const point of entry.points) {
      const row = rows.get(point.x) ?? { x: point.x };
      row[entry.id] = point.y;
      rows.set(point.x, row);
    }
  }

  return [...rows.values()];
}

interface TooltipEntry {
  readonly dataKey?: string | number | undefined;
  readonly payload?: { readonly x?: string | undefined } | undefined;
}

/**
 * The tooltip.
 *
 * Reads the display string the server sent for that exact point, so a hovered
 * value and a printed value can never disagree.
 *
 * Exported for its own test rather than only through a simulated hover: driving
 * Recharts' mouse handling in jsdom tests Recharts, not this mapping.
 */
export function SeriesTooltip(props: {
  readonly series?: readonly ChartSeries[] | undefined;
  readonly active?: boolean | undefined;
  readonly payload?: readonly TooltipEntry[] | undefined;
}): ReactElement | null {
  const { series = [], active, payload } = props;
  if (active !== true || payload === undefined || payload.length === 0) return null;

  const x = payload[0]?.payload?.x;
  if (x === undefined) return null;

  return (
    <div className="bg-surface-raised border-border rounded-md border px-2 py-1 text-xs shadow-sm">
      <p className="text-text-subtle">{x}</p>
      {payload.map((entry) => {
        const match = series.find((candidate) => candidate.id === entry.dataKey);
        const point = match?.points.find((candidate) => candidate.x === x);
        if (match === undefined || point === undefined) return null;

        return (
          <p key={match.id} className="text-text font-medium">
            {match.label}: {point.label}
          </p>
        );
      })}
    </div>
  );
}
