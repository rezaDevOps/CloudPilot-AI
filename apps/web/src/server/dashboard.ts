import { withCorrelation } from '@cloudpilot/logging';
import type { CorrelationId, WidgetSlot } from '@cloudpilot/types';

import type { SlotResponse } from '../dashboard-contract.js';

// The role-to-permission mapping comes from the composition root rather than
// being reimplemented here: a second mapping is how a widget becomes visible in
// one surface and hidden in another.
import { permissionsFor as permissionsOf } from './composition/container.js';
import type { Container } from './composition/container.js';
import { getContainer } from './composition/runtime.js';
import { establishContext, type IncomingRequest } from './request-context.js';

/**
 * The BFF's one job, for a slot.
 *
 * ```
 * decode → authenticate → resolve tenant → invoke → encode
 * ```
 *
 * There is no business logic here and no room for any: every step is a call into
 * something that already exists. Validation, authorization, policy, tracing,
 * audit, metrics and caching all happen inside `OperationDispatcher`, which
 * `SlotResolver` drives — this function must not, and does not, repeat any of
 * them.
 *
 * What it returns is a `RenderedSlot`: display-ready widgets a viewer is already
 * authorized to see. Nothing else crosses to the browser.
 */
export async function loadSlot(request: IncomingRequest, slot: WidgetSlot): Promise<SlotResponse> {
  return await resolveSlotFor(await getContainer(), request, slot);
}

/**
 * The same work, against a container the caller supplies.
 *
 * Split out so the BFF's one job is testable without a process-wide container
 * and without an environment: a test builds a container from injected
 * configuration and calls this directly.
 */
export async function resolveSlotFor(
  container: Container,
  request: IncomingRequest,
  slot: WidgetSlot,
): Promise<SlotResponse> {
  // Reuse an inbound id when there is one, so a request that crossed a proxy or
  // a load balancer keeps one identity end to end.
  const inbound = request.headers['x-correlation-id'];
  const correlationId = (inbound ?? crypto.randomUUID()) as CorrelationId;

  return await withCorrelation({ correlationId }, async () => {
    const context = await establishContext(container, request, correlationId);

    if (!context.ok) {
      container.logger.warn('Request could not be authenticated', {
        errorCode: context.error.code,
      });
      return { unauthenticated: true, correlationId };
    }

    const resolved = await container.slots.resolve({
      slot,
      // Best size first. Each widget takes the first it supports, so one request
      // produces a mixed grid rather than forcing every tile to one size.
      layouts: ['compact', 'standard', 'wide', 'full'],
      theme: 'light',
      principal: context.value.principal.principal,
      tenant: context.value.tenant,
      grantedPermissions: permissionsOf(context.value.principal.principal),
      correlationId,
    });

    return { slot: resolved, correlationId };
  });
}
