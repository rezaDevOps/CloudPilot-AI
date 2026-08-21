/**
 * Lambda Function URL event → `Request`.
 *
 * The one piece of the Lambda launcher worth testing: header casing, the cookie
 * array, base64 bodies and the forwarded host are each a way to hand the
 * application a request that differs from what the browser sent, and every one
 * of them is invisible until something downstream misbehaves.
 *
 * Lives here rather than in `lambda/web.mjs` for that reason — a launcher should
 * be too small to be wrong, and this is the part that could be.
 */

/** Function URL payload format 2.0, narrowed to what the application needs. */
export interface FunctionUrlEvent {
  readonly rawPath?: string;
  readonly rawQueryString?: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** Function URLs deliver cookies as an array, not as a header. */
  readonly cookies?: readonly string[];
  readonly body?: string;
  readonly isBase64Encoded?: boolean;
  readonly requestContext?: { readonly http?: { readonly method?: string } };
}

export function toRequest(event: FunctionUrlEvent): Request {
  const method = event.requestContext?.http?.method ?? 'GET';
  const headers = event.headers ?? {};

  // CloudFront sits in front, so the host the browser used arrives forwarded.
  // Using the Lambda URL's own host would make every absolute URL the
  // application builds point at the origin instead of the site.
  const host = headers['x-forwarded-host'] ?? headers['host'] ?? 'localhost';
  const protocol = headers['x-forwarded-proto'] ?? 'https';
  const query =
    event.rawQueryString !== undefined && event.rawQueryString !== ''
      ? `?${event.rawQueryString}`
      : '';

  const requestHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) requestHeaders.set(name, value);
  }

  // The application reads cookies through the framework's `getCookies()`, which
  // expects the header. Without this, a session would be invisible.
  if (event.cookies !== undefined && event.cookies.length > 0) {
    requestHeaders.set('cookie', event.cookies.join('; '));
  }

  const url = `${protocol}://${host}${event.rawPath ?? '/'}${query}`;

  // GET and HEAD may not carry a body; constructing a Request with one throws.
  if (method === 'GET' || method === 'HEAD' || event.body === undefined) {
    return new Request(url, { method, headers: requestHeaders });
  }

  return new Request(url, {
    method,
    headers: requestHeaders,
    body: event.isBase64Encoded === true ? Buffer.from(event.body, 'base64') : event.body,
  });
}
