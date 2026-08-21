import { ok, toCloudPilotError, type CloudPilotError } from '@cloudpilot/shared';
import type { CorrelationId } from '@cloudpilot/types';

import type { PortResult } from '../../ports/common.js';
import type {
  DomainEvent,
  EventBusPort,
  EventSubscription,
  NotificationMessage,
  NotificationPort,
  NotificationTarget,
} from '../../ports/messaging.js';
import type { LoggerPort } from '../../ports/observability.js';
import { NoOpLogger } from './observability.js';

export interface RejectedEvent {
  readonly event: DomainEvent;
  readonly reason: string;
}

/**
 * Synchronous in-process event bus.
 *
 * Three behaviours are deliberate, and all three mirror what a real broker does:
 *
 * 1. **Publishing never fails because a handler failed.** A subscriber throwing
 *    must not break the publisher — otherwise adding a consumer could break an
 *    unrelated producer, reintroducing the coupling events exist to remove.
 * 2. **Payloads are validated against the consumer's schema.** A mismatch is a
 *    counted, logged rejection rather than a silent `undefined` inside a handler.
 * 3. **Handlers run in isolation from one another.** One failing does not
 *    prevent the rest from receiving the event.
 */
export class InProcessEventBus implements EventBusPort {
  readonly #subscriptions = new Map<string, Set<EventSubscription<never>>>();
  readonly #logger: LoggerPort;
  readonly #published: DomainEvent[] = [];
  readonly #rejected: RejectedEvent[] = [];
  readonly #failures: CloudPilotError[] = [];

  public constructor(logger: LoggerPort = new NoOpLogger()) {
    this.#logger = logger;
  }

  public get published(): readonly DomainEvent[] {
    return this.#published;
  }

  /** Events a subscriber refused because the payload failed its schema. */
  public get rejected(): readonly RejectedEvent[] {
    return this.#rejected;
  }

  /** Errors thrown or returned by handlers. Surfaced for tests and diagnostics. */
  public get failures(): readonly CloudPilotError[] {
    return this.#failures;
  }

  public async publish(event: DomainEvent): PortResult<void> {
    this.#published.push(event);

    const subscribers = this.#subscriptions.get(subscriptionKey(event.name, event.version));
    if (subscribers === undefined || subscribers.size === 0) return ok(undefined);

    for (const subscription of subscribers) {
      await this.#deliver(subscription, event);
    }

    return ok(undefined);
  }

  public subscribe<TPayload>(subscription: EventSubscription<TPayload>): () => void {
    const key = subscriptionKey(subscription.eventName, subscription.version);
    const existing = this.#subscriptions.get(key) ?? new Set<EventSubscription<never>>();

    existing.add(subscription as unknown as EventSubscription<never>);
    this.#subscriptions.set(key, existing);

    return () => {
      existing.delete(subscription as unknown as EventSubscription<never>);
    };
  }

  public clear(): void {
    this.#subscriptions.clear();
    this.#published.length = 0;
    this.#rejected.length = 0;
    this.#failures.length = 0;
  }

  async #deliver(subscription: EventSubscription, event: DomainEvent): Promise<void> {
    const validated = subscription.schema.safeParse(event.payload);

    if (!validated.success) {
      const reason = validated.error.issues.map((issue) => issue.message).join('; ');
      this.#rejected.push({ event, reason });
      this.#logger.warn('Rejected event: payload failed the subscriber schema', {
        event: event.name,
        version: event.version,
        source: event.source,
        reason,
      });
      return;
    }

    try {
      const result = await subscription.handle(validated.data, event, {
        logger: this.#logger,
        correlationId: event.correlationId,
      });

      if (!result.ok) {
        this.#failures.push(result.error);
        this.#logger.error('Event handler returned a failure', result.error, {
          event: event.name,
        });
      }
    } catch (cause: unknown) {
      const error = toCloudPilotError(cause, { event: event.name });
      this.#failures.push(error);
      this.#logger.error('Event handler threw', error, { event: event.name });
    }
  }
}

function subscriptionKey(name: string, version: number): string {
  return `${name}@${String(version)}`;
}

export interface CapturedNotification {
  readonly target: NotificationTarget;
  readonly message: NotificationMessage;
}

/** Captures notifications instead of sending them. */
export class InMemoryNotifier implements NotificationPort {
  readonly #sent: CapturedNotification[] = [];

  public get sent(): readonly CapturedNotification[] {
    return this.#sent;
  }

  public send(target: NotificationTarget, message: NotificationMessage): PortResult<void> {
    this.#sent.push({ target, message });
    return Promise.resolve(ok(undefined));
  }

  public clear(): void {
    this.#sent.length = 0;
  }
}

/** Writes notifications to a logger. The MVP default. */
export class ConsoleNotifier implements NotificationPort {
  readonly #logger: LoggerPort;

  public constructor(logger: LoggerPort) {
    this.#logger = logger;
  }

  public send(target: NotificationTarget, message: NotificationMessage): PortResult<void> {
    this.#logger.info('Notification', {
      channel: target.channel,
      address: target.address,
      severity: message.severity,
      subject: message.subject,
    });
    return Promise.resolve(ok(undefined));
  }
}

export function correlationOf(event: DomainEvent): CorrelationId {
  return event.correlationId;
}
