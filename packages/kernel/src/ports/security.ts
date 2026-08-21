import type {
  Brand,
  CorrelationId,
  Iso8601DateTime,
  JsonValue,
  TenantContext,
} from '@cloudpilot/types';

import type { PortResult } from './common.js';
import { createPortToken, type PortToken } from './token.js';

// ── Secrets ─────────────────────────────────────────────────────────────────

/** An opaque reference — a name or ARN, never the secret itself. */
export type SecretRef = Brand<string, 'SecretRef'>;

/**
 * A resolved secret.
 *
 * Wrapped rather than returned as a bare `string` so it cannot be logged by
 * accident: `toJSON` and `toString` both redact, meaning an object spread into
 * a log line or serialized into an error context reveals nothing. The value is
 * reachable only by calling `expose()`, which is greppable in review.
 */
export interface SecretValue {
  expose(): string;
  toString(): string;
  toJSON(): string;
}

export interface SecretsPort {
  get(ref: SecretRef): PortResult<SecretValue>;
  /** Best-effort cache invalidation, for rotation. */
  invalidate(ref: SecretRef): PortResult<void>;
}

// ── Authentication ──────────────────────────────────────────────────────────

/**
 * A request to authenticate, in no particular protocol.
 *
 * Headers and cookies rather than a framework's request object: the port must be
 * implementable by an HTTP host, an MCP server and a CLI alike, and a
 * `NextRequest` in this signature would make the kernel a web package.
 */
export interface AuthenticationRequest {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly cookies: Readonly<Record<string, string | undefined>>;
  /** For adapters that need it — an OIDC redirect URI, say. Never parsed here. */
  readonly url?: string;
}

/**
 * The outcome of authenticating, kept separate from `TenantContext` on purpose.
 *
 * `PrincipalContext` answers *who is calling and how do we know*. `TenantContext`
 * answers *which estate they are calling about*. Different ports resolve them, at
 * different points in the lifecycle, and they change independently — a service
 * account with no tenant and a user who can act across two are both expressible
 * only while the two stay apart.
 *
 * The `method` and `authenticatedAt` fields exist for audit: "allowed" is a much
 * weaker record than "allowed, on a session established eleven hours ago by a
 * local development adapter".
 */
export interface PrincipalContext {
  readonly principal: Principal;
  readonly authenticatedAt: Iso8601DateTime;
  /** How identity was established. Recorded in the audit trail; never branched on. */
  readonly method: 'local-dev' | 'session' | 'oidc' | 'api-key' | 'service';
  /** Opaque session handle, when the adapter has one. Never a token or a claim. */
  readonly sessionId?: string;
}

/**
 * "Who is calling?"
 *
 * Deliberately distinct from `AuthorizationPort`, which answers "may they?".
 * Conflating the two produces a system that cannot express an authenticated user
 * who is allowed nothing, which is precisely the state a new sign-up is in.
 *
 * An implementation must never trust identity asserted by the caller. A browser
 * sends a session handle; the adapter resolves it. Accepting a principal, a role
 * list or a tenant id from the client would be self-service privilege
 * escalation.
 *
 * Returning `UnauthenticatedError` means "no valid identity"; the host decides
 * whether that is a redirect, a 401 or a prompt. Maps onto Cognito, Auth0,
 * Entra, or a signed cookie.
 */
export interface AuthenticationPort {
  authenticate(request: AuthenticationRequest): PortResult<PrincipalContext>;
}

// ── Tenancy ─────────────────────────────────────────────────────────────────

/**
 * "Which estate is this request about?"
 *
 * Resolved from the principal, after authentication and before authorization —
 * authorization decisions are frequently tenant-scoped, and the operation cache
 * is tenant-keyed, so the tenant has to be known before either runs.
 *
 * A single-tenant deployment binds an adapter that returns one context. That is
 * not a placeholder: it is the correct implementation of this port for that
 * topology, and the shape is already plural so a second tenant is data.
 */
export interface TenantResolverPort {
  resolve(principal: Principal): PortResult<TenantContext>;
}

// ── Authorization ───────────────────────────────────────────────────────────

export interface Principal {
  readonly id: string;
  readonly type: 'user' | 'service' | 'agent';
  readonly tenantId?: string;
  readonly roles: readonly string[];
  readonly attributes?: Readonly<Record<string, JsonValue>>;
}

export interface ResourceRef {
  readonly type: string;
  readonly id: string;
  readonly tenantId?: string;
}

export type AuthzDecision =
  { readonly effect: 'allow' } | { readonly effect: 'deny'; readonly reason: string };

/**
 * "May this principal invoke this operation?"
 *
 * Evaluated once at the transport boundary, before dispatch. Identity-centric
 * and coarse. Maps onto Cedar, Amazon Verified Permissions or OPA.
 */
export interface AuthorizationPort {
  can(
    principal: Principal,
    action: string,
    resource: ResourceRef,
    context?: Readonly<Record<string, JsonValue>>,
  ): PortResult<AuthzDecision>;
}

// ── Policy ──────────────────────────────────────────────────────────────────

/**
 * A condition attached to an allow.
 *
 * The reason `PolicyPort` cannot collapse into `AuthorizationPort`: "allow, but
 * redact account ids" and "allow, but cap this invocation at 50k tokens" are
 * not decisions an authorization system expresses, and an autonomous agent
 * needs exactly that shape.
 */
export type Obligation =
  | { readonly kind: 'redact'; readonly fields: readonly string[] }
  | { readonly kind: 'limitTokens'; readonly maxTokens: number }
  | { readonly kind: 'limitCost'; readonly maxCostUsd: string }
  | { readonly kind: 'requireApproval'; readonly approverRole: string }
  | { readonly kind: 'audit'; readonly level: 'standard' | 'detailed' };

export interface PolicyRequest {
  readonly principal: Principal;
  /** The agent action under evaluation: `finops.cost_explorer.query`. */
  readonly action: string;
  readonly resource?: ResourceRef;
  readonly agentId?: string;
  readonly context: Readonly<Record<string, JsonValue>>;
}

export type PolicyDecision =
  | { readonly effect: 'allow'; readonly obligations: readonly Obligation[] }
  | { readonly effect: 'deny'; readonly reason: string; readonly ruleId: string };

/**
 * "May this action proceed, given runtime context?"
 *
 * Evaluated inside the agent loop, per step — not once at the edge. Maps onto
 * AgentCore Policy and Bedrock Guardrails.
 */
export interface PolicyPort {
  evaluate(request: PolicyRequest): PortResult<PolicyDecision>;
}

// ── Audit ───────────────────────────────────────────────────────────────────

export type AuditOutcome = 'success' | 'failure' | 'denied';

export interface AuditEvent {
  readonly action: string;
  readonly principal: Principal;
  readonly resource?: ResourceRef;
  readonly outcome: AuditOutcome;
  readonly occurredAt: Iso8601DateTime;
  readonly correlationId: CorrelationId;
  readonly attributes: Readonly<Record<string, JsonValue>>;
}

/**
 * The compliance record.
 *
 * Not a logger. Logs are operational, sampled and lossy; audit is complete,
 * immutable, retained and tamper-evident. Conflating them buys either
 * unaffordable log retention or an unusable audit trail.
 *
 * Every tool call, AWS read, agent decision and policy denial is recorded here,
 * which is what makes a Compliance Agent feasible later rather than a rewrite.
 */
export interface AuditPort {
  record(event: AuditEvent): PortResult<void>;
}

export const SECRETS_PORT: PortToken<SecretsPort> = createPortToken(
  'security.secrets',
  'Secret resolution',
);

export const AUTHENTICATION_PORT: PortToken<AuthenticationPort> = createPortToken(
  'security.authentication',
  'Establishes who is calling, before any authorization decision',
);

export const TENANT_RESOLVER_PORT: PortToken<TenantResolverPort> = createPortToken(
  'security.tenant-resolver',
  'Resolves the tenant estate a request operates on',
);

export const AUTHORIZATION_PORT: PortToken<AuthorizationPort> = createPortToken(
  'security.authorization',
  'Principal-level authorization at the transport boundary',
);

export const POLICY_PORT: PortToken<PolicyPort> = createPortToken(
  'security.policy',
  'Agent action policy with obligations',
);

export const AUDIT_PORT: PortToken<AuditPort> = createPortToken(
  'security.audit',
  'Immutable compliance audit trail',
);
