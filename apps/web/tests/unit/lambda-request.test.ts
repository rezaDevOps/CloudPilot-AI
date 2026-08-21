import { describe, expect, it } from 'vitest';

import { toRequest, type FunctionUrlEvent } from '../../src/server/lambda-request.js';

/**
 * The Lambda seam.
 *
 * Each of these is a way to hand the application a request that differs from
 * what the browser actually sent — and every one is invisible until something
 * downstream misbehaves for a reason nobody can trace.
 */

function event(overrides: Partial<FunctionUrlEvent> = {}): FunctionUrlEvent {
  return {
    rawPath: '/dashboard',
    rawQueryString: '',
    headers: { host: 'lambda-url.on.aws' },
    requestContext: { http: { method: 'GET' } },
    ...overrides,
  };
}

describe('the URL the application sees', () => {
  it('uses the forwarded host, not the origin the browser never named', () => {
    // CloudFront sits in front. Using the Lambda URL's own host would make every
    // absolute URL the application builds point at the origin instead of the
    // site — including a redirect after sign-in.
    const request = toRequest(
      event({
        headers: { host: 'lambda-url.on.aws', 'x-forwarded-host': 'cloudpilot.example.com' },
      }),
    );

    expect(new URL(request.url).host).toBe('cloudpilot.example.com');
  });

  it('honours the forwarded protocol', () => {
    const request = toRequest(event({ headers: { host: 'x', 'x-forwarded-proto': 'https' } }));
    expect(request.url.startsWith('https://')).toBe(true);
  });

  it('carries the query string', () => {
    const request = toRequest(event({ rawQueryString: 'days=7&includeSummary=false' }));
    const url = new URL(request.url);

    expect(url.searchParams.get('days')).toBe('7');
    expect(url.searchParams.get('includeSummary')).toBe('false');
  });

  it('omits the question mark when there is no query', () => {
    expect(toRequest(event()).url).toBe('https://lambda-url.on.aws/dashboard');
  });

  it('defaults the path rather than producing an invalid URL', () => {
    const { rawPath: _omitted, ...withoutPath } = event();
    expect(new URL(toRequest(withoutPath).url).pathname).toBe('/');
  });
});

describe('cookies', () => {
  it('rebuilds the header from the array Function URLs deliver', () => {
    // The application reads cookies through the framework's `getCookies()`,
    // which expects the header. Without this a session would be invisible and
    // every request would look anonymous.
    const request = toRequest(event({ cookies: ['session=abc', 'theme=dark'] }));

    expect(request.headers.get('cookie')).toBe('session=abc; theme=dark');
  });

  it('leaves the header absent when there are no cookies', () => {
    expect(toRequest(event()).headers.get('cookie')).toBeNull();
  });
});

describe('bodies', () => {
  it('passes a JSON body through', async () => {
    const request = toRequest(
      event({
        requestContext: { http: { method: 'POST' } },
        body: '{"days":7}',
        headers: { host: 'x', 'content-type': 'application/json' },
      }),
    );

    expect(await request.text()).toBe('{"days":7}');
  });

  it('decodes a base64 body', async () => {
    const request = toRequest(
      event({
        requestContext: { http: { method: 'POST' } },
        body: Buffer.from('{"days":30}').toString('base64'),
        isBase64Encoded: true,
      }),
    );

    expect(await request.text()).toBe('{"days":30}');
  });

  it('never attaches a body to GET, which would throw', () => {
    // Constructing a Request with a GET body throws, and the launcher must not
    // be the thing that takes the function down.
    expect(() => toRequest(event({ body: 'ignored' }))).not.toThrow();
    expect(toRequest(event({ body: 'ignored' })).body).toBeNull();
  });

  it('never attaches a body to HEAD', () => {
    const request = toRequest(
      event({ requestContext: { http: { method: 'HEAD' } }, body: 'ignored' }),
    );

    expect(request.body).toBeNull();
  });
});

describe('headers', () => {
  it('forwards every header the caller sent', () => {
    const request = toRequest(
      event({
        headers: { host: 'x', 'x-correlation-id': 'corr-1', 'accept-language': 'en-GB' },
      }),
    );

    expect(request.headers.get('x-correlation-id')).toBe('corr-1');
    expect(request.headers.get('accept-language')).toBe('en-GB');
  });

  it('skips an undefined header rather than sending the string "undefined"', () => {
    const request = toRequest(event({ headers: { host: 'x', 'x-nothing': undefined } }));
    expect(request.headers.get('x-nothing')).toBeNull();
  });
});
