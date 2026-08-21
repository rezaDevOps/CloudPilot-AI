import { getContainer } from '../src/server/composition/runtime.js';
import { runWeeklyReport } from '../src/server/worker.js';

/**
 * The scheduled worker's Lambda entry.
 *
 * A launcher, exactly like `serve.mjs`: it adapts one host's calling convention
 * to the application and does nothing else. EventBridge Scheduler invokes it;
 * everything that follows — tenant resolution, authorization, policy, the FinOps
 * operation, audit, storage — is the code the interactive path already runs.
 *
 * The event is deliberately ignored. A schedule that could pass parameters would
 * be a second place the report's shape is decided, and the plugin already
 * declares it.
 */
export async function handler(): Promise<{
  readonly ok: true;
  readonly correlationId: string;
  readonly key: string;
}> {
  const container = await getContainer();
  const result = await runWeeklyReport(container);

  if ('errorCode' in result) {
    // Thrown, not returned. A Lambda that returns success after a failed run
    // never trips the `Errors` alarm and never triggers the scheduler's retry —
    // the weekly report would simply stop happening, silently.
    throw new Error(`Weekly report failed: ${result.errorCode} (${result.correlationId})`);
  }

  return { ok: true, correlationId: result.correlationId, key: result.key };
}
