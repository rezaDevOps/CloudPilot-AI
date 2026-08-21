/**
 * Response security headers.
 *
 * Applied to every response by a single request middleware rather than per
 * route, because a header that protects "most" pages protects none of the ones
 * someone forgot.
 */

export interface SecurityHeaderOptions {
  /**
   * Adds `Strict-Transport-Security` and `Secure` cookie expectations.
   *
   * Off in development, where the origin is plain HTTP and HSTS would pin a
   * developer's browser to HTTPS on localhost for a year.
   */
  readonly https: boolean;
  /** Per-response nonce for the framework's inline hydration scripts. */
  readonly nonce?: string;
}

/**
 * The Content-Security-Policy.
 *
 * `script-src` uses a per-response nonce rather than `unsafe-inline`. TanStack
 * Start emits inline scripts to hand the server-rendered router state to the
 * client, and those are the only inline scripts on the page — a nonce covers
 * them exactly, where `unsafe-inline` would also cover anything an injection
 * managed to place.
 *
 * `style-src` does allow `unsafe-inline`, and that is a genuine, documented
 * concession: React sets `style` attributes for the layout widths a chart needs,
 * and the framework injects a stylesheet element during SSR. Neither can carry a
 * nonce today. The exposure is bounded — an attacker who can inject a `style`
 * attribute can restyle the page but cannot execute script, which is what
 * `script-src` is for.
 *
 * `connect-src 'self'` is the one that matters most for this platform: the
 * browser cannot reach AWS, Bedrock or any other origin even if code somehow
 * tried.
 */
function contentSecurityPolicy(options: SecurityHeaderOptions): string {
  // `'self'` plus a nonce, deliberately **without** `'strict-dynamic'`.
  // `strict-dynamic` tells a browser to ignore host allowlists entirely and
  // trust only what a nonced script loads — which blocked the framework's own
  // module entry and left the page server-rendered but never hydrated. It earns
  // its cost when a host list cannot be enumerated; here every script is
  // same-origin, so `'self'` is both accurate and enforceable.
  const script =
    options.nonce === undefined
      ? "script-src 'self'"
      : `script-src 'self' 'nonce-${options.nonce}'`;

  return [
    "default-src 'self'",
    script,
    // See the note above: a documented, bounded concession.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    // No cloud endpoint, no telemetry endpoint, no third party.
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    // The modern replacement for X-Frame-Options, and stricter: no ancestor at
    // all, so the dashboard cannot be framed for a clickjacking overlay.
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "worker-src 'self'",
    "manifest-src 'self'",
    ...(options.https ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

export function securityHeaders(options: SecurityHeaderOptions): Readonly<Record<string, string>> {
  return {
    'content-security-policy': contentSecurityPolicy(options),

    // Stops a browser from second-guessing a declared content type, which is how
    // a JSON response becomes an executed script.
    'x-content-type-options': 'nosniff',

    // Kept alongside `frame-ancestors` for browsers that honour only this one.
    'x-frame-options': 'DENY',

    // A cost report's URL can name a period and an account; an outbound request
    // should not carry that to another origin.
    'referrer-policy': 'strict-origin-when-cross-origin',

    // Nothing here needs a camera, a microphone, a location or a payment
    // handler. Denying them removes an entire class of prompt.
    'permissions-policy': [
      'accelerometer=()',
      'autoplay=()',
      'camera=()',
      'display-capture=()',
      'encrypted-media=()',
      'fullscreen=(self)',
      'geolocation=()',
      'gyroscope=()',
      'magnetometer=()',
      'microphone=()',
      'midi=()',
      'payment=()',
      'usb=()',
    ].join(', '),

    // Isolates this origin from cross-origin popups and embeds.
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',

    // A dashboard is per-user data. A shared cache must never keep it.
    'cache-control': 'no-store',

    ...(options.https
      ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
      : {}),
  };
}

/**
 * Cookie attributes for a session, when a real authentication adapter lands.
 *
 * No session cookie exists today: `LocalDevAuthentication` establishes identity
 * without one, deliberately, because a development login form is a development
 * login form that eventually ships. This is the policy the first real adapter
 * must use, kept here so the decision is recorded rather than rediscovered.
 */
export const SESSION_COOKIE_POLICY = {
  httpOnly: true,
  sameSite: 'lax',
  path: '/',
  /** Always true outside development; a session cookie on plain HTTP is a session in the clear. */
  secure: true,
} as const;
