import { ConfigurationError, NotFoundError, err, ok } from '@cloudpilot/shared';
import type { Iso8601DateTime, TenantContext } from '@cloudpilot/types';

import type { PortResult } from '../../ports/common.js';
import type {
  AuditEvent,
  AuditPort,
  AuthenticationPort,
  AuthenticationRequest,
  AuthorizationPort,
  AuthzDecision,
  PolicyDecision,
  PolicyPort,
  PolicyRequest,
  Principal,
  PrincipalContext,
  ResourceRef,
  SecretRef,
  SecretsPort,
  SecretValue,
  TenantResolverPort,
} from '../../ports/security.js';

const REDACTED = '[REDACTED]';

/**
 * Wraps a secret so it cannot be leaked by accident.
 *
 * `toString` and `toJSON` both redact, so interpolating into a log message,
 * spreading into an error context or serializing a config object reveals
 * nothing. Reading the real value requires `expose()`, which is greppable in
 * review — the point is to make disclosure deliberate rather than incidental.
 */
export function createSecretValue(value: string): SecretValue {
  return {
    expose: () => value,
    toString: () => REDACTED,
    toJSON: () => REDACTED,
  };
}

/** Resolves secrets from an injected map. Never reads `process.env` directly. */
export class InMemorySecrets implements SecretsPort {
  readonly #secrets: Map<string, string>;

  public constructor(secrets: Readonly<Record<string, string>> = {}) {
    this.#secrets = new Map(Object.entries(secrets));
  }

  public get(ref: SecretRef): PortResult<SecretValue> {
    const value = this.#secrets.get(ref);
    if (value === undefined) {
      // The context carries the reference, never a value — this error will be
      // logged.
      return Promise.resolve(err(new NotFoundError('Secret not found', { context: { ref } })));
    }
    return Promise.resolve(ok(createSecretValue(value)));
  }

  public invalidate(_ref: SecretRef): PortResult<void> {
    return Promise.resolve(ok(undefined));
  }

  public set(ref: string, value: string): void {
    this.#secrets.set(ref, value);
  }
}

/**
 * Denies everything.
 *
 * **The production default.** A security port that fails open ships a system
 * that looks secure while enforcing nothing; the only safe default is refusal,
 * so an unconfigured deployment is loudly broken rather than quietly open.
 */
export class DenyAllAuthorization implements AuthorizationPort {
  public can(
    _principal: Principal,
    action: string,
    _resource: ResourceRef,
  ): PortResult<AuthzDecision> {
    return Promise.resolve(
      ok({
        effect: 'deny',
        reason: `No authorization provider is configured; denying '${action}' by default`,
      } as const),
    );
  }
}

/**
 * Allows everything.
 *
 * For local development and tests only. Construction requires an explicit
 * acknowledgement so it can never be selected by a defaulting mistake, and the
 * composition root additionally refuses to bind it in production.
 */
export class AllowAllAuthorization implements AuthorizationPort {
  public constructor(acknowledgement: 'I understand this disables authorization') {
    void acknowledgement;
  }

  public can(
    _principal: Principal,
    _action: string,
    _resource: ResourceRef,
  ): PortResult<AuthzDecision> {
    return Promise.resolve(ok({ effect: 'allow' } as const));
  }
}

/** Denies every agent action. The production default, for the same reason. */
export class DenyAllPolicy implements PolicyPort {
  public evaluate(request: PolicyRequest): PortResult<PolicyDecision> {
    return Promise.resolve(
      ok({
        effect: 'deny',
        reason: `No policy provider is configured; denying '${request.action}' by default`,
        ruleId: 'default-deny',
      } as const),
    );
  }
}

/** Allows every agent action, with no obligations. Development and tests only. */
export class AllowAllPolicy implements PolicyPort {
  public constructor(acknowledgement: 'I understand this disables policy enforcement') {
    void acknowledgement;
  }

  public evaluate(_request: PolicyRequest): PortResult<PolicyDecision> {
    return Promise.resolve(ok({ effect: 'allow', obligations: [] } as const));
  }
}

/**
 * Collects audit events in memory.
 *
 * Append-only: there is no delete or update, mirroring the immutability a real
 * audit sink (CloudTrail Lake, S3 Object Lock) guarantees. `clear()` exists
 * solely for test isolation and is not part of `AuditPort`.
 */
export class InMemoryAuditSink implements AuditPort {
  readonly #events: AuditEvent[] = [];

  public get events(): readonly AuditEvent[] {
    return this.#events;
  }

  public record(event: AuditEvent): PortResult<void> {
    this.#events.push(event);
    return Promise.resolve(ok(undefined));
  }

  public findByAction(action: string): readonly AuditEvent[] {
    return this.#events.filter((event) => event.action === action);
  }

  public clear(): void {
    this.#events.length = 0;
  }
}

/**
 * Authentication for local development.
 *
 * Returns one fixed principal without consulting the request at all. That is the
 * point: a developer running the platform offline has no identity provider, and
 * the alternative — a login form backed by a hard-coded password — is a login
 * form that eventually ships.
 *
 * **It refuses to construct when `allowInsecureLocalAuth` is false.** The flag
 * comes from validated configuration, and `loadConfig` already rejects it under
 * `NODE_ENV=production`, so this adapter is unreachable in production by
 * construction rather than by discipline. Two independent guards for one
 * property, because the property is "anyone can be anyone".
 */
export class LocalDevAuthentication implements AuthenticationPort {
  readonly #context: PrincipalContext;

  public constructor(options: {
    readonly principal: Principal;
    /** Must be `true`. Named after the config field so the call site reads as an assertion. */
    readonly allowInsecureLocalAuth: boolean;
    readonly now?: () => Date;
  }) {
    if (!options.allowInsecureLocalAuth) {
      throw new ConfigurationError(
        'LocalDevAuthentication requires allowInsecureLocalAuth; bind a real AuthenticationPort instead',
        { context: { adapter: 'LocalDevAuthentication' } },
      );
    }

    const now = options.now ?? ((): Date => new Date());

    this.#context = {
      principal: options.principal,
      authenticatedAt: now().toISOString() as Iso8601DateTime,
      method: 'local-dev',
    };
  }

  public authenticate(_request: AuthenticationRequest): PortResult<PrincipalContext> {
    // The request is ignored deliberately. Reading a header here would create a
    // way to choose an identity from the client, which is the vulnerability this
    // adapter is otherwise careful not to have.
    return Promise.resolve(ok(this.#context));
  }
}

/**
 * The tenant resolver for a single-tenant deployment.
 *
 * Not a stub. One tenant is the correct answer for this topology, and the shape
 * it returns is already plural, so the second tenant is a different adapter
 * rather than a different signature.
 */
export class SingleTenantResolver implements TenantResolverPort {
  readonly #tenant: TenantContext;

  public constructor(tenant: TenantContext) {
    if (!tenant.accounts.some((account) => account.accountId === tenant.defaultAccountId)) {
      // Caught here rather than at the first query that uses it, where the
      // symptom would be an empty report rather than a misconfiguration.
      throw new ConfigurationError('The default account is not among the tenant accounts', {
        context: {
          tenantId: tenant.tenantId,
          defaultAccountId: tenant.defaultAccountId,
          accounts: tenant.accounts.map((account) => account.accountId),
        },
      });
    }

    this.#tenant = tenant;
  }

  public resolve(_principal: Principal): PortResult<TenantContext> {
    return Promise.resolve(ok(this.#tenant));
  }
}
