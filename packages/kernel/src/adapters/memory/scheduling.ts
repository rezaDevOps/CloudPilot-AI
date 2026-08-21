import { ConflictError, err, ok } from '@cloudpilot/shared';

import type { PortResult } from '../../ports/common.js';
import type { ScheduleDefinition, ScheduleHandle, SchedulerPort } from '../../ports/scheduling.js';

/**
 * Records schedules without executing them.
 *
 * Deliberately does **not** start timers. A library that spawns background
 * intervals leaks them into every test run and makes process shutdown
 * unreliable. Registration is the part worth asserting; execution belongs to
 * EventBridge Scheduler, whose adapter also only registers.
 *
 * This is what lets the Weekly Cost Report be declared as genuinely weekly at
 * Milestone 6, with the in-memory-to-EventBridge swap being a binding change.
 */
export class InMemoryScheduler implements SchedulerPort {
  readonly #schedules = new Map<string, ScheduleDefinition>();

  public schedule(definition: ScheduleDefinition): PortResult<ScheduleHandle> {
    const existing = this.#schedules.get(definition.name);

    // Re-registering the same name with a different definition is almost always
    // a mistake — two plugins colliding, or a rename that left the old entry
    // behind. Idempotent re-registration of an identical definition is fine.
    if (existing !== undefined && !isSameDefinition(existing, definition)) {
      return Promise.resolve(
        err(
          new ConflictError('A different schedule is already registered under this name', {
            context: { name: definition.name },
          }),
        ),
      );
    }

    this.#schedules.set(definition.name, definition);
    return Promise.resolve(ok(definition.name as ScheduleHandle));
  }

  public cancel(handle: ScheduleHandle): PortResult<void> {
    this.#schedules.delete(handle);
    return Promise.resolve(ok(undefined));
  }

  public list(): PortResult<readonly ScheduleDefinition[]> {
    return Promise.resolve(ok([...this.#schedules.values()]));
  }

  public clear(): void {
    this.#schedules.clear();
  }
}

function isSameDefinition(left: ScheduleDefinition, right: ScheduleDefinition): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
