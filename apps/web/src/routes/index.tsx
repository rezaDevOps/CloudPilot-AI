import { createFileRoute, redirect } from '@tanstack/react-router';

/**
 * The entry point.
 *
 * `redirect` is thrown rather than returned — that is the router's control-flow
 * signal, not an error, which is why the lint rule about throwing non-errors is
 * disabled for exactly this line.
 */
export const Route = createFileRoute('/')({
  beforeLoad: () => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the router's redirect signal
    throw redirect({ to: '/dashboard' });
  },
});
