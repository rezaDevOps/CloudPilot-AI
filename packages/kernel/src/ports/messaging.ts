import type { CorrelationId, Iso8601DateTime, JsonValue, PluginId } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { PortResult } from './common.js';
import type { LoggerPort } from './observability.js';
import { createPortToken, type PortToken } from './token.js';

/**
 * A fact that has already happened, published by one plugin for any number of
 * unknown consumers.
 *
 * The payload is `JsonValue`, not a generic type parameter tied to the
 * producer's module. Typing it structurally would require the consumer to
 * import the producer's types, which is exactly the compile-time coupling the
 * plugin architecture forbids.
 */
export interface DomainEvent {
  /** Namespaced and past-tense: `finops.weekly_report.generated`. */
  readonly name: string;
  /** Payload contract version. A breaking change publishes v2 alongside v1. */
  readonly version: number;
  readonly source: PluginId;
  readonly occurredAt: Iso8601DateTime;
  readonly correlationId: CorrelationId;
  readonly payload: JsonValue;
}

export interface EventHandlerContext {
  readonly logger: LoggerPort;
  readonly correlationId: CorrelationId;
}

/**
 * A consumer-declared subscription.
 *
 * The consumer supplies `schema` and validates the producer's payload itself.
 * This is the consumer-driven-contract pattern: it trades compile-time type
 * checking across the plugin boundary — impossible without an import — for
 * runtime validation, so a producer changing shape yields a logged, counted
 * rejection instead of a silent `undefined` deep in a handler.
 */
export interface EventSubscription<TPayload = unknown> {
  readonly eventName: string;
  readonly version: number;
  readonly schema: ZodType<TPayload>;
  handle(payload: TPayload, event: DomainEvent, context: EventHandlerContext): PortResult<void>;
}

export interface EventBusPort {
  publish(event: DomainEvent): PortResult<void>;

  /** Returns an unsubscribe function so a plugin can detach during `onStop`. */
  subscribe<TPayload>(subscription: EventSubscription<TPayload>): () => void;
}

/**
 * Preserves the payload type while producing the erased form that
 * `PluginRegistration.subscriptions` holds.
 *
 * Same reasoning as `defineOperation`: the erasure is sound because the bus
 * validates every payload against `subscription.schema` before invoking
 * `handle`, so the handler genuinely receives `TPayload`.
 */
export function defineSubscription<TPayload>(
  subscription: EventSubscription<TPayload>,
): EventSubscription {
  return subscription;
}

// ── Notifications ───────────────────────────────────────────────────────────

export type NotificationChannel = 'email' | 'slack' | 'teams' | 'sms' | 'webhook' | 'console';

export interface NotificationTarget {
  readonly channel: NotificationChannel;
  /** Channel-specific address: an email, a Slack channel id, a webhook URL. */
  readonly address: string;
}

export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface NotificationMessage {
  readonly subject: string;
  /** Markdown. Adapters downgrade to plain text where the channel requires it. */
  readonly body: string;
  readonly severity: NotificationSeverity;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface NotificationPort {
  send(target: NotificationTarget, message: NotificationMessage): PortResult<void>;
}

export const EVENT_BUS_PORT: PortToken<EventBusPort> = createPortToken(
  'messaging.events',
  'Domain event publish and subscribe',
);

export const NOTIFICATION_PORT: PortToken<NotificationPort> = createPortToken(
  'messaging.notifications',
  'Outbound notifications',
);
