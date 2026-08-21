import { describe, expect, it } from 'vitest';

import { runWithNonce, currentNonce } from '../../src/server/nonce.js';
import { SESSION_COOKIE_POLICY, securityHeaders } from '../../src/server/security-headers.js';

/**
 * The header policy, unit-tested for its *content*.
 *
 * Whether a browser honours it is a different question, answered in
 * `tests/e2e/csp.spec.ts` by loading the page under the policy and checking that
 * it hydrates. Both matter: a policy can be well-formed and still break the app,
 * or work fine and permit too much.
 */

describe('Content-Security-Policy', () => {
  it('uses a nonce for script, never unsafe-inline', () => {
    const csp = securityHeaders({ https: true, nonce: 'abc123' })['content-security-policy'] ?? '';

    expect(csp).toContain("script-src 'self' 'nonce-abc123'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toContain('unsafe-eval');
  });

  it('omits strict-dynamic, which would discard the same-origin allowlist', () => {
    // It blocked the framework's own module entry and left the page rendered
    // but never hydrated — every script here is same-origin, so `'self'` is both
    // accurate and enforceable.
    const csp = securityHeaders({ https: true, nonce: 'abc' })['content-security-policy'] ?? '';
    expect(csp).not.toContain('strict-dynamic');
  });

  it('permits inline style, and only style', () => {
    // The documented concession: React sets style attributes for chart sizing
    // and the framework injects a stylesheet during SSR, neither of which can
    // carry a nonce. An attacker who can inject a style attribute can restyle
    // the page; they cannot execute script.
    const csp = securityHeaders({ https: true })['content-security-policy'] ?? '';

    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it('forbids framing, plugins and a rewritten base URI', () => {
    const csp = securityHeaders({ https: true })['content-security-policy'] ?? '';

    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  it('confines every outbound connection to this origin', () => {
    // The one that matters most for this platform: the browser cannot reach
    // AWS, Bedrock or any telemetry endpoint even if code tried.
    const csp = securityHeaders({ https: true })['content-security-policy'] ?? '';
    expect(csp).toContain("connect-src 'self'");
  });

  it('upgrades insecure requests only where there is TLS to upgrade to', () => {
    expect(securityHeaders({ https: true })['content-security-policy']).toContain(
      'upgrade-insecure-requests',
    );
    expect(securityHeaders({ https: false })['content-security-policy']).not.toContain(
      'upgrade-insecure-requests',
    );
  });
});

describe('the remaining headers', () => {
  it('sets the full set', () => {
    const headers = securityHeaders({ https: true, nonce: 'n' });

    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['permissions-policy']).toContain('camera=()');
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
    // A dashboard is per-user data; a shared cache must never keep it.
    expect(headers['cache-control']).toBe('no-store');
  });

  it('sends HSTS only over TLS', () => {
    // Pinning a developer's browser to HTTPS on localhost for a year is a bad
    // afternoon for everyone.
    expect(securityHeaders({ https: true })['strict-transport-security']).toContain('max-age=');
    expect(securityHeaders({ https: false })['strict-transport-security']).toBeUndefined();
  });

  it('denies every powerful browser capability the product does not use', () => {
    const policy = securityHeaders({ https: true })['permissions-policy'] ?? '';

    for (const capability of ['geolocation', 'microphone', 'payment', 'usb']) {
      expect(policy).toContain(`${capability}=()`);
    }
  });
});

describe('the session cookie policy', () => {
  it('is HttpOnly, Secure and SameSite', () => {
    // No session cookie exists yet — local development authenticates without
    // one, deliberately. This is the policy the first real adapter must use,
    // recorded so the decision is not rediscovered under time pressure.
    expect(SESSION_COOKIE_POLICY).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: true,
    });
  });
});

describe('the per-request nonce', () => {
  it('is visible to the render inside its scope', () => {
    expect(runWithNonce('abc', () => currentNonce())).toBe('abc');
  });

  it('is absent outside one, so a missing nonce fails loudly rather than reusing one', () => {
    expect(currentNonce()).toBeUndefined();
  });

  it('does not leak between concurrent scopes', async () => {
    const [first, second] = await Promise.all([
      runWithNonce('one', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return currentNonce();
      }),
      runWithNonce('two', async () => {
        await Promise.resolve();
        return currentNonce();
      }),
    ]);

    expect([first, second]).toEqual(['one', 'two']);
  });
});
