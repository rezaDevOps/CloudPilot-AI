import type {
  AuditPort,
  AuthorizationPort,
  CachePort,
  ClockPort,
  IdGeneratorPort,
  LoggerPort,
  MetricsPort,
  OperationContext,
  OperationDefinition,
  PolicyPort,
  Principal,
  TracingPort,
  TransportKind,
} from '@cloudpilot/kernel';
import {
  PolicyDeniedError,
  UnauthenticatedError,
  UnauthorizedError,
  ValidationError,
  err,
  ok,
  toCloudPilotError,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type {
  CorrelationId,
  Iso8601DateTime,
  OperationId,
  Result,
  Seconds,
  TenantContext,
} from '@cloudpilot/types';

import type { OperationRegistry } from './registry.js';

export interface DispatchRequest {
  readonly operationId: OperationId;
  /** Raw and unvalidated, exactly as the transport decoded it. */
  readonly input: unknown;
  readonly principal: Principal | undefined;
  /**
   * The estate the call operates on.
   *
   * Resolved by the host after authentication and before dispatch, and passed
   * through untouched: the pipeline threads a tenant, it does not decide one.
   */
  readonly tenant?: TenantContext;
  readonly transport: TransportKind;
  readonly correlationId?: CorrelationId;
  readonly deadline?: Iso8601DateTime;
  readonly locale?: string;
}

export interface DispatchResult {
  readonly output: unknown;
  readonly correlationId: CorrelationId;
}

export interface DispatcherDependencies {
  readonly registry: OperationRegistry;
  readonly authz: AuthorizationPort;
  readonly policy: PolicyPort;
  readonly audit: AuditPort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
  /**
   * Optional result cache.
   *
   * Consulted **after** authorization and policy, never before — see `#run`.
   * Absent means every call reaches its handler, which is the correct default
   * for a CLI and for any host that has not thought about invalidation.
   */
  readonly cache?: CachePort;
}

/**
 * The one pipeline every transport shares.
 *
 * ```
 * resolve → validate input → authenticate → authorize → policy
 *         → trace → handle → validate output → audit → measure
 * ```
 *
 * Writing this once, here, is the reason the transport layer exists. Were each
 * adapter to run its own sequence, the guarantees would drift: a tool reachable
 * over MCP would eventually skip the authorization check that the REST route
 * performs, and nothing would notice until it mattered. Because every adapter
 * calls `dispatch`, a plugin author cannot forget any of these steps and an
 * adapter author cannot omit one.
 *
 * Output is validated as well as input. A handler that returns the wrong shape
 * is a bug that would otherwise reach a client as malformed JSON or a broken
 * chart; catching it here turns it into a server-side error with a correlation
 * id attached.
 */
export class OperationDispatcher {
  readonly #deps: DispatcherDependencies;

  public constructor(deps: DispatcherDependencies) {
    this.#deps = deps;
  }

  public async dispatch(
    request: DispatchRequest,
  ): Promise<Result<DispatchResult, CloudPilotError>> {
    const { registry, logger, metrics, tracing, ids } = this.#deps;
    const correlationId = request.correlationId ?? ids.correlationId();

    const scoped = logger.child({
      operation: request.operationId,
      transport: request.transport,
      correlationId,
    });

    const found = registry.get(request.operationId);
    if (!found.ok) {
      metrics.counter('operation.unknown', 1, { transport: request.transport });
      return err(found.error);
    }

    const { operation } = found.value;

    return await tracing.withSpan(
      `operation.${operation.id}`,
      async () => {
        const started = this.#deps.clock.epochMillis();

        const outcome = await this.#run(operation, request, correlationId, scoped);
        const durationMs = this.#deps.clock.epochMillis() - started;

        metrics.histogram('operation.duration', durationMs, 'Milliseconds', {
          operation: operation.id,
          transport: request.transport,
        });

        metrics.counter(outcome.ok ? 'operation.succeeded' : 'operation.failed', 1, {
          operation: operation.id,
          transport: request.transport,
          ...(outcome.ok ? {} : { errorCode: outcome.error.code }),
        });

        await this.#audit(operation, request, correlationId, outcome);

        if (!outcome.ok) {
          scoped.warn('Operation failed', { errorCode: outcome.error.code, durationMs });
          return err(outcome.error);
        }

        // A successful call leaves a record too. Logging only failures makes the
        // absence of a line ambiguous — silence could mean "worked" or "never
        // arrived" — and leaves no latency signal outside the metric stream,
        // which a local run has nowhere to send.
        scoped.info('Operation completed', { durationMs });

        return ok({ output: outcome.value, correlationId });
      },
      { operation: operation.id, transport: request.transport },
    );
  }

  async #run(
    operation: OperationDefinition,
    request: DispatchRequest,
    correlationId: CorrelationId,
    logger: LoggerPort,
  ): Promise<Result<unknown, CloudPilotError>> {
    // 1 ── Input validation, before anything else touches the payload.
    const parsedInput = operation.input.safeParse(request.input);
    if (!parsedInput.success) {
      return err(
        new ValidationError('Input failed schema validation', {
          context: {
            operation: operation.id,
            issues: parsedInput.error.issues.map(
              (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
            ),
          },
        }),
      );
    }

    // 2 ── Authentication.
    if (operation.auth === 'required' && request.principal === undefined) {
      return err(
        new UnauthenticatedError('This operation requires an authenticated caller', {
          context: { operation: operation.id },
        }),
      );
    }

    const principal: Principal = request.principal ?? ANONYMOUS;

    // 3 ── Authorization, at the transport boundary.
    if (operation.auth === 'required') {
      const decision = await this.#deps.authz.can(principal, operation.id, {
        type: 'operation',
        id: operation.id,
      });

      if (!decision.ok) return err(decision.error);

      if (decision.value.effect === 'deny') {
        return err(
          new UnauthorizedError('Not authorized to invoke this operation', {
            context: { operation: operation.id, reason: decision.value.reason },
          }),
        );
      }
    }

    // 4 ── Policy, for operations that declared a policy requirement.
    if (operation.policy !== undefined) {
      const decision = await this.#deps.policy.evaluate({
        principal,
        action: operation.policy.action,
        context: { operation: operation.id, transport: request.transport },
        ...(operation.policy.resourceType === undefined
          ? {}
          : { resource: { type: operation.policy.resourceType, id: operation.id } }),
      });

      if (!decision.ok) return err(decision.error);

      if (decision.value.effect === 'deny') {
        return err(
          new PolicyDeniedError('Denied by policy', {
            context: {
              operation: operation.id,
              rule: decision.value.ruleId,
              reason: decision.value.reason,
            },
          }),
        );
      }

      // Obligations are recorded rather than silently dropped: an allow that
      // carries "redact these fields" is not the same as a plain allow, and the
      // audit trail must be able to show which was granted.
      if (decision.value.obligations.length > 0) {
        logger.info('Policy allowed with obligations', {
          obligations: decision.value.obligations.map((obligation) => obligation.kind),
        });
      }
    }

    // 5 ── The handler, possibly served from cache.
    const context: OperationContext = {
      principal,
      correlationId,
      logger,
      transport: request.transport,
      ...(request.tenant === undefined ? {} : { tenant: request.tenant }),
      ...(request.locale === undefined ? {} : { locale: request.locale }),
      ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
    };

    const invoke = async (): Promise<Result<unknown, CloudPilotError>> => {
      try {
        return await operation.handle(parsedInput.data, context);
      } catch (cause: unknown) {
        // Plugin code is third-party from the platform's perspective; a thrown
        // handler must not escape as an unhandled rejection.
        return err(toCloudPilotError(cause, { operation: operation.id }));
      }
    };

    const handled = await this.#cached(operation, request, parsedInput.data, logger, invoke);

    if (!handled.ok) return handled;

    // 6 ── Output validation.
    const parsedOutput = operation.output.safeParse(handled.value);
    if (!parsedOutput.success) {
      logger.error('Handler returned a value that violates its declared output schema', undefined, {
        issues: parsedOutput.error.issues.map((issue) => issue.message),
      });

      return err(
        new ValidationError('Operation produced an invalid response', {
          context: { operation: operation.id },
        }),
      );
    }

    return ok(parsedOutput.data);
  }

  /**
   * Serves a query from cache, or runs it and stores the result.
   *
   * **Position in the pipeline is the security property.** This runs after
   * authentication, authorization and policy have all passed, so a cache hit is
   * reachable only by a caller who would have been allowed to compute the value
   * anyway. Caching in front of `dispatch` — the obvious place, and the one a
   * BFF would reach for — would turn the cache into an authorization bypass: the
   * second caller gets the first caller's data without a decision being made.
   *
   * The key is scoped by tenant, provider and account rather than by principal.
   * That is correct only while an operation's output depends on the estate and
   * not on who asked, which is true of every operation today. An operation whose
   * output becomes principal-dependent must either widen this key or stop
   * declaring `cache` — recorded in docs/architecture/web.md (ADR-5) so it is a
   * decision rather than an accident.
   *
   * Commands are never cached, whatever they declare.
   */
  async #cached(
    operation: OperationDefinition,
    request: DispatchRequest,
    input: unknown,
    logger: LoggerPort,
    invoke: () => Promise<Result<unknown, CloudPilotError>>,
  ): Promise<Result<unknown, CloudPilotError>> {
    const { cache } = this.#deps;

    if (cache === undefined || operation.cache === undefined || operation.kind !== 'query') {
      return await invoke();
    }

    const key = cacheKey(operation.id, request.tenant, input);

    // A failure is never cached: `getOrSet` stores whatever `load` returns, so
    // the Result is unwrapped here and an error is re-thrown past the cache and
    // converted back on the other side. Caching a transient upstream failure for
    // fifteen minutes turns a blip into an outage.
    const stored = await cache.getOrSet(
      key,
      operation.cache.ttlSeconds as Seconds,
      async () => {
        const result = await invoke();
        if (!result.ok) throw new CachedCallFailed(result.error);
        return result.value;
      },
      operation.output,
    );

    if (!stored.ok) {
      // The adapter wraps a thrown loader through `toCloudPilotError`, which
      // preserves the original as `cause` rather than the instance itself — so
      // the chain is walked rather than the identity trusted. An adapter that
      // discarded the cause would simply degrade to the direct call below.
      const handlerFailure = unwrapCachedFailure(stored.error);
      if (handlerFailure !== undefined) return err(handlerFailure);

      const cause = stored.error;

      // The cache itself misbehaved. Degrade to a direct call rather than
      // failing the request: a cache is an optimisation, and an optimisation
      // that can take the system down is a liability.
      logger.warn('Cache unavailable; invoking the handler directly', {
        errorCode: cause.code,
      });
      return await invoke();
    }

    return ok(stored.value);
  }

  /**
   * Records the call.
   *
   * Audit runs for failures as well as successes — a denial is precisely the
   * event a compliance reviewer looks for, so recording only the happy path
   * would produce a trail that answers the wrong question.
   */
  async #audit(
    operation: OperationDefinition,
    request: DispatchRequest,
    correlationId: CorrelationId,
    outcome: Result<unknown, CloudPilotError>,
  ): Promise<void> {
    const denied =
      !outcome.ok &&
      (outcome.error.code === 'UNAUTHORIZED' ||
        outcome.error.code === 'POLICY_DENIED' ||
        outcome.error.code === 'UNAUTHENTICATED');

    const recorded = await this.#deps.audit.record({
      action: operation.id,
      principal: request.principal ?? ANONYMOUS,
      resource: { type: 'operation', id: operation.id },
      outcome: outcome.ok ? 'success' : denied ? 'denied' : 'failure',
      occurredAt: this.#deps.clock.now(),
      correlationId,
      attributes: {
        transport: request.transport,
        // The estate the call operated on. `principal.tenantId` is an identity
        // *claim*; this is the tenant that was actually resolved, and it is the
        // one a compliance reviewer needs — "who did what, to whose data".
        ...(request.tenant === undefined
          ? {}
          : {
              tenantId: request.tenant.tenantId,
              accountId: request.tenant.defaultAccountId,
            }),
        ...(outcome.ok ? {} : { errorCode: outcome.error.code }),
      },
    });

    if (!recorded.ok) {
      // An audit sink failure must not fail the request it was recording —
      // that would let an unavailable sink become an outage. It is logged at
      // error level so the gap is visible.
      this.#deps.logger.error('Failed to record audit event', recorded.error, {
        operation: operation.id,
      });
    }
  }
}

/** The principal used for `auth: 'public'` operations. */
const ANONYMOUS: Principal = {
  id: 'anonymous',
  type: 'service',
  roles: [],
};

/**
 * Carries a handler failure out through `CachePort.getOrSet`.
 *
 * `getOrSet` stores whatever `load` returns, and a `Result` in the error state
 * is a perfectly ordinary value to it. Throwing is the only way to tell the
 * cache "do not store this", and this wrapper is what lets the original error
 * survive the round trip unchanged.
 */
class CachedCallFailed extends Error {
  public readonly failure: CloudPilotError;

  public constructor(failure: CloudPilotError) {
    super(failure.message);
    this.name = 'CachedCallFailed';
    this.failure = failure;
  }
}

/**
 * Recovers a handler failure that travelled out through the cache as a throw.
 *
 * Walks the `cause` chain, bounded: a cycle in `cause` would otherwise hang the
 * request, and a chain longer than a few links means something other than this
 * wrapper is involved.
 */
function unwrapCachedFailure(error: unknown): CloudPilotError | undefined {
  let current: unknown = error;

  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof CachedCallFailed) return current.failure;
    if (!(current instanceof Error)) return undefined;
    current = current.cause;
  }

  return undefined;
}

/**
 * Builds a cache key.
 *
 * Tenant first, so `invalidatePrefix('op:v1:{tenantId}:')` can clear one
 * tenant's entries and structurally cannot reach another's. The input is
 * serialised with its keys sorted, so `{ days: 7, includeSummary: false }` and
 * `{ includeSummary: false, days: 7 }` are one entry rather than two.
 */
function cacheKey(
  operationId: OperationId,
  tenant: TenantContext | undefined,
  input: unknown,
): string {
  const scope =
    tenant === undefined
      ? 'no-tenant'
      : `${tenant.tenantId}:${providerOf(tenant)}:${tenant.defaultAccountId}`;

  return `op:v1:${scope}:${operationId}:${stableHash(input)}`;
}

function providerOf(tenant: TenantContext): string {
  return (
    tenant.accounts.find((account) => account.accountId === tenant.defaultAccountId)?.provider ??
    'unknown'
  );
}

/**
 * A stable digest of an operation's input.
 *
 * FNV-1a over a canonical serialisation. Not cryptographic and does not need to
 * be: a collision would serve one tenant's report for a different parameter set
 * within the same tenant, which is a correctness bug rather than a disclosure,
 * and 32 bits over a handful of parameter shapes makes one vanishingly unlikely.
 * The alternative — `node:crypto` — would put a Node built-in into a package
 * that must stay runtime-neutral.
 */
function stableHash(value: unknown): string {
  const canonical = canonicalise(value);
  let hash = 0x811c9dc5;

  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  return hash.toString(16).padStart(8, '0');
}

function canonicalise(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // `JSON.stringify` is typed as returning `string` but yields `undefined` for
    // a symbol, a function or `undefined` itself — all of which reach here from
    // an operation's parsed input only if a schema permitted them.
    const serialised: unknown = JSON.stringify(value);
    return typeof serialised === 'string' ? serialised : 'undefined';
  }
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalise(entry)}`);

  return `{${entries.join(',')}}`;
}
