import type { CloudPilotError } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

/**
 * The return type of every asynchronous port method.
 *
 * Ports never throw for expected conditions. An adapter that wraps a throwing
 * SDK converts at its own boundary, so business logic sees one uniform failure
 * shape regardless of which implementation is bound.
 */
export type PortResult<T> = Promise<Result<T, CloudPilotError>>;
