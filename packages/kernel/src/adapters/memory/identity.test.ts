import { ConfigurationError } from '@cloudpilot/shared';
import type { CloudAccountRef, TenantContext, TenantId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import type { AuthenticationRequest, Principal } from '../../ports/security.js';
import { LocalDevAuthentication, SingleTenantResolver } from './security.js';

/**
 * Identity and tenancy adapters.
 *
 * The two ports that decide *who* and *which estate*, kept separate on purpose:
 * a service account has a principal and no user, and a background job may have a
 * tenant and no principal at all. Folding them together removes both.
 */

const principal: Principal = { id: 'dev', type: 'user', roles: ['operator'] };

const account: CloudAccountRef = {
  provider: 'aws' as never,
  accountId: '111122223333',
  displayName: 'Sandbox',
  regions: ['us-east-1'],
};

function tenant(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    tenantId: 'local' as TenantId,
    displayName: 'Local Development',
    accounts: [account],
    defaultAccountId: account.accountId,
    ...overrides,
  };
}

const request: AuthenticationRequest = { headers: {}, cookies: {} };

describe('LocalDevAuthentication', () => {
  it('returns a principal context, not merely a principal', () => {
    // The audit trail needs to record how identity was established, not only
    // that it was.
    const auth = new LocalDevAuthentication({ principal, allowInsecureLocalAuth: true });

    return auth.authenticate(request).then((result) => {
      expect(result.ok && result.value.principal).toEqual(principal);
      expect(result.ok && result.value.method).toBe('local-dev');
      expect(result.ok && result.value.authenticatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  it('refuses to construct without the insecure flag', () => {
    // The flag comes from validated configuration, and `loadConfig` already
    // refuses it under NODE_ENV=production — two independent guards for one
    // property, because the property is "anyone can be anyone".
    expect(() => new LocalDevAuthentication({ principal, allowInsecureLocalAuth: false })).toThrow(
      ConfigurationError,
    );
  });

  it('ignores the request entirely, so identity cannot be chosen by the caller', async () => {
    const auth = new LocalDevAuthentication({ principal, allowInsecureLocalAuth: true });

    const spoofed = await auth.authenticate({
      headers: { 'x-user-id': 'admin', 'x-roles': 'admin,owner' },
      cookies: { principal: JSON.stringify({ id: 'admin', roles: ['admin'] }) },
    });

    expect(spoofed.ok && spoofed.value.principal.id).toBe('dev');
    expect(spoofed.ok && spoofed.value.principal.roles).toEqual(['operator']);
  });

  it('stamps the authentication time from an injectable clock', async () => {
    const auth = new LocalDevAuthentication({
      principal,
      allowInsecureLocalAuth: true,
      now: () => new Date('2026-08-12T09:00:00.000Z'),
    });

    const result = await auth.authenticate(request);
    expect(result.ok && result.value.authenticatedAt).toBe('2026-08-12T09:00:00.000Z');
  });
});

describe('SingleTenantResolver', () => {
  it('resolves the configured tenant for any principal', async () => {
    const resolver = new SingleTenantResolver(tenant());
    const result = await resolver.resolve(principal);

    expect(result.ok && result.value.tenantId).toBe('local');
    expect(result.ok && result.value.accounts).toHaveLength(1);
  });

  it('rejects a default account that is not among the tenant accounts', () => {
    // Caught at construction rather than at the first query that uses it, where
    // the symptom would be an empty report rather than a misconfiguration.
    expect(() => new SingleTenantResolver(tenant({ defaultAccountId: '999988887777' }))).toThrow(
      ConfigurationError,
    );
  });

  it('carries accounts as a list from the first version', () => {
    // The second account is data, not a signature change.
    const twoAccounts = new SingleTenantResolver(
      tenant({
        accounts: [account, { ...account, accountId: '444455556666', displayName: 'Prod' }],
      }),
    );

    return twoAccounts.resolve(principal).then((result) => {
      expect(result.ok && result.value.accounts).toHaveLength(2);
    });
  });

  it('keeps tenancy out of the principal', () => {
    // `Principal.tenantId` remains an identity claim; the authoritative estate
    // is the resolved TenantContext. A resolver that read the claim and returned
    // it unchecked would let a caller choose its own tenant.
    const claimed: Principal = { ...principal, tenantId: 'someone-elses-tenant' };
    const resolver = new SingleTenantResolver(tenant());

    return resolver.resolve(claimed).then((result) => {
      expect(result.ok && result.value.tenantId).toBe('local');
    });
  });
});
