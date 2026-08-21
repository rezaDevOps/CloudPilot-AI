import type { Brand } from './brand.js';

/**
 * The tenancy vocabulary.
 *
 * ```
 * User ──▶ Tenant ──▶ Cloud Account(s) ──▶ Provider ──▶ Plugin
 * ```
 *
 * These types live in the type-only root because both the kernel (which
 * resolves a tenant) and the transport layer (which threads one through
 * dispatch) need them, and neither should depend on the other to name a tenant.
 *
 * **`TenantContext` is deliberately separate from `Principal`.** They answer
 * different questions, are resolved by different ports at different points in
 * the request lifecycle, and change independently: *who is calling* is settled
 * by authentication, *which estate they are calling about* by tenant
 * resolution. Folding the second into the first is how a system ends up unable
 * to let one user act across two tenants, or unable to run a background job for
 * a tenant with no user at all.
 */

export type TenantId = Brand<string, 'TenantId'>;

/**
 * Identifies a cloud provider implementation.
 *
 * A branded string rather than a closed union: adding a provider must not
 * require editing a shared file, which is the whole point of the abstraction.
 * The known values live in `@cloudpilot/cloud`, which re-exports this type.
 */
export type ProviderId = Brand<string, 'ProviderId'>;

/**
 * One cloud account a tenant owns.
 *
 * A tenant holds several, potentially across providers — which is why this is a
 * list from the first version rather than a `provider` and `accountId` pair
 * hoisted onto the tenant. Adding the second account later would otherwise mean
 * changing every signature that carries a tenant.
 */
export interface CloudAccountRef {
  readonly provider: ProviderId;
  /** Opaque to the platform: an AWS account id, an Azure subscription, a GCP project. */
  readonly accountId: string;
  readonly displayName: string;
  /** Empty means "the provider's default", which the adapter resolves. */
  readonly regions: readonly string[];
}

/**
 * The estate a request is operating on.
 *
 * Resolved once per request, from the authenticated principal, and threaded
 * downward. A plugin may scope its queries by it; today FinOps does not, because
 * doing so would be new business behaviour. The boundary exists so that adding
 * a second tenant later is a resolver change rather than a redesign — and so
 * that the operation cache can be tenant-keyed from the very first release.
 */
export interface TenantContext {
  readonly tenantId: TenantId;
  readonly displayName: string;
  readonly accounts: readonly CloudAccountRef[];
  /** Which account an operation uses when it names none. Always present in `accounts`. */
  readonly defaultAccountId: string;
}
