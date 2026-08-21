import type { Assert, Equals, ViewTone, WidgetStatus } from '@cloudpilot/types';
import { z } from 'zod';

import { WIDGET_CATEGORIES, WIDGET_LAYOUTS } from './widget.js';

/**
 * Runtime validation for widget view models.
 *
 * The view model is the contract between a plugin's projection and the design
 * system, and it crosses a process boundary: the BFF serialises it, a browser
 * deserialises it. A boundary that is only typed is not checked at all once
 * `JSON.parse` is involved, so it is validated at the seam — the same reasoning
 * that puts a schema on every operation.
 *
 * Validating here rather than in `@cloudpilot/ui` is deliberate. The design
 * system receiving something malformed is already a bug on the server; making
 * the browser the enforcement point would put a decision in the one place that
 * must not make decisions.
 */

const VIEW_TONES = ['primary', 'accent', 'neutral', 'warning', 'danger', 'success'] as const;
const VIEW_SENTIMENTS = ['positive', 'negative', 'neutral'] as const;
const VIEW_ALIGNMENTS = ['start', 'end'] as const;
const WIDGET_STATUSES = ['ready', 'loading', 'empty', 'error'] as const;

type _TonesMatch = Assert<Equals<ViewTone, (typeof VIEW_TONES)[number]>>;
type _StatusesMatch = Assert<Equals<WidgetStatus, (typeof WIDGET_STATUSES)[number]>>;

const toneSchema = z.enum(VIEW_TONES);

const tableColumnSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  align: z.enum(VIEW_ALIGNMENTS),
  emphasis: z.boolean().optional(),
});

const tableRowSchema = z.object({
  id: z.string().min(1),
  // Every cell is a display-ready string. A number here would mean the browser
  // has to format it, which is the decision this contract exists to prevent.
  cells: z.record(z.string(), z.string()),
  muted: z.boolean().optional(),
});

export const metricViewSchema = z.object({
  category: z.literal('metric'),
  value: z.string(),
  label: z.string(),
  caption: z.string().optional(),
  delta: z
    .object({
      value: z.string(),
      direction: z.enum(['up', 'down', 'flat']),
      sentiment: z.enum(VIEW_SENTIMENTS),
      comparedTo: z.string().optional(),
    })
    .optional(),
});

export const tableViewSchema = z.object({
  category: z.literal('table'),
  columns: z.array(tableColumnSchema).min(1, 'A table needs at least one column'),
  rows: z.array(tableRowSchema),
  caption: z.string().optional(),
});

export const chartViewSchema = z.object({
  category: z.literal('chart'),
  kind: z.enum(['line', 'bar', 'area']),
  series: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string(),
        tone: toneSchema,
        points: z.array(
          z.object({
            x: z.string(),
            y: z.number().finite(),
            label: z.string(),
          }),
        ),
      }),
    )
    .min(1, 'A chart needs at least one series'),
  xAxisLabel: z.string().optional(),
  yAxisLabel: z.string().optional(),
  yTicks: z.array(z.object({ value: z.number().finite(), label: z.string() })),
});

/**
 * Narrative blocks.
 *
 * Structured, never markup. Narrative content is largely model-generated, and a
 * string the browser interprets as Markdown or HTML would make an LLM's output
 * an injection vector into the DOM. There is nothing to escape here because
 * there is nothing to parse.
 */
const narrativeBlockSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('heading'),
    level: z.union([z.literal(2), z.literal(3)]),
    text: z.string(),
  }),
  z.object({ kind: z.literal('paragraph'), text: z.string() }),
  z.object({ kind: z.literal('list'), ordered: z.boolean(), items: z.array(z.string()) }),
  z.object({ kind: z.literal('callout'), tone: toneSchema, text: z.string() }),
  z.object({
    kind: z.literal('table'),
    columns: z.array(tableColumnSchema).min(1),
    rows: z.array(tableRowSchema),
  }),
]);

export const narrativeViewSchema = z.object({
  category: z.literal('narrative'),
  blocks: z.array(narrativeBlockSchema),
  attribution: z.string().optional(),
});

export const documentViewSchema = z.object({
  category: z.literal('document'),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  blocks: z.array(narrativeBlockSchema),
  downloads: z
    .array(z.object({ label: z.string(), href: z.string(), mediaType: z.string() }))
    .optional(),
});

export const timelineViewSchema = z.object({
  category: z.literal('timeline'),
  events: z.array(
    z.object({
      id: z.string().min(1),
      timestamp: z.string(),
      title: z.string(),
      description: z.string().optional(),
      tone: toneSchema,
    }),
  ),
});

export const widgetContentSchema = z.discriminatedUnion('category', [
  metricViewSchema,
  tableViewSchema,
  chartViewSchema,
  narrativeViewSchema,
  documentViewSchema,
  timelineViewSchema,
]);

/**
 * A widget resolved and ready to paint.
 *
 * Two invariants are enforced rather than documented, because both fail quietly
 * otherwise: `ready` without content renders a blank card, and content whose
 * category contradicts the descriptor renders the wrong component.
 */
/**
 * The descriptor as the browser sees it.
 *
 * An allow-list, mirroring `PublicWidgetDescriptor`. Validating against the full
 * `widgetDescriptorSchema` here would *permit* `permissions`, `operationId` and
 * `params` to cross — which is exactly the leak this narrowing exists to stop,
 * and which a security test caught before it shipped.
 */
export const publicWidgetDescriptorSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().positive(),
    title: z.string().min(1),
    description: z.string().min(1),
    category: z.enum(WIDGET_CATEGORIES),
    order: z.number().int().optional(),
    refreshIntervalSeconds: z.number().int().positive().optional(),
  })
  // `strict` is the assertion: an extra key is a rejection, not a silent
  // pass-through. Without it, a descriptor spread wholesale into a response
  // would validate and disclose everything it carries.
  .strict();

export const renderedWidgetSchema = z
  .object({
    descriptor: publicWidgetDescriptorSchema,
    status: z.enum(WIDGET_STATUSES),
    layout: z.enum(WIDGET_LAYOUTS),
    content: widgetContentSchema.optional(),
    message: z.string().optional(),
    updatedAt: z.string().optional(),
    correlationId: z.string().optional(),
  })
  .refine((widget) => widget.status !== 'ready' || widget.content !== undefined, {
    message: 'A ready widget must carry content',
    path: ['content'],
  })
  .refine(
    (widget) =>
      widget.content === undefined || widget.content.category === widget.descriptor.category,
    {
      message: 'Content category must match the descriptor category',
      path: ['content', 'category'],
    },
  );

/*
 * Schema-to-type agreement is checked at runtime, in `widget-view.test.ts`,
 * rather than with a type-level assertion here.
 *
 * Neither direction of assignability is usable: the published types declare
 * `readonly` arrays, which Zod does not infer, and `exactOptionalPropertyTypes`
 * rejects Zod's `T | undefined` widening of optional properties. Both are
 * TypeScript details rather than contract differences, and forcing them to line
 * up would mean weakening the published types to suit the validator.
 *
 * A fixture annotated with the published type and parsed by the schema proves
 * exactly what matters — a value the type permits is a value the schema
 * accepts — and fails on a renamed field, a dropped field or a changed literal.
 */
