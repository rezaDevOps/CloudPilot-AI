import type { Brand, Iso8601DateTime, JsonValue } from '@cloudpilot/types';

import type { PortResult } from './common.js';
import { createPortToken, type PortToken } from './token.js';

export type ScheduleHandle = Brand<string, 'ScheduleHandle'>;

/** A cron expression, or a one-shot instant. */
export type ScheduleTrigger =
  | { readonly kind: 'cron'; readonly expression: string; readonly timezone: string }
  | { readonly kind: 'once'; readonly at: Iso8601DateTime };

/**
 * A recurring or one-shot job.
 *
 * `operationId` rather than a callback: the handler must be addressable by name
 * so a distributed scheduler (EventBridge Scheduler) can invoke it in a process
 * that never saw the closure. A function reference would confine this port to
 * in-process implementations forever.
 */
export interface ScheduleDefinition {
  /** Stable and unique per plugin — re-registering replaces rather than duplicates. */
  readonly name: string;
  readonly trigger: ScheduleTrigger;
  readonly operationId: string;
  readonly input: JsonValue;
  readonly enabled: boolean;
  readonly description?: string;
}

export interface SchedulerPort {
  schedule(definition: ScheduleDefinition): PortResult<ScheduleHandle>;
  cancel(handle: ScheduleHandle): PortResult<void>;
  list(): PortResult<readonly ScheduleDefinition[]>;
}

export const SCHEDULER_PORT: PortToken<SchedulerPort> = createPortToken(
  'scheduling.scheduler',
  'Recurring and one-shot job scheduling',
);
