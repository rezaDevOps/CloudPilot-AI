/**
 * The `awslambda` global.
 *
 * Injected by the Lambda Node runtime and declared nowhere in the SDK, so it has
 * to be described here. Narrowed to what the streaming entry actually uses —
 * a wider declaration would invite calls that fail only in production.
 */
declare global {
  const awslambda: {
    streamifyResponse(
      handler: (event: unknown, responseStream: NodeJS.WritableStream) => Promise<void>,
    ): unknown;
    HttpResponseStream: {
      from(
        stream: NodeJS.WritableStream,
        metadata: { statusCode: number; headers: Record<string, string> },
      ): NodeJS.WritableStream;
    };
  };
}

export {};
