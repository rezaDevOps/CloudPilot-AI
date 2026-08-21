import { HeadContent, Outlet, Scripts, createRootRoute } from '@tanstack/react-router';
import type { ReactElement, ReactNode } from 'react';

import { AppShell } from '../components/app-shell.js';
import { AppError } from '../components/app-error.js';
import styles from '../styles.css?url';

/**
 * The application shell and the outermost error boundary.
 *
 * A throw that reaches here has escaped both the widget-level isolation in the
 * BFF and the page-level boundary, so the surface is deliberately plain: a
 * message, and a correlation id if one survived. Rendering anything that could
 * itself fail — a chart, a data-driven header — would risk a blank page.
 */
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'CloudPilot AI' },
    ],
    links: [{ rel: 'stylesheet', href: styles }],
  }),
  errorComponent: ({ error }) => (
    <RootDocument>
      <AppError error={error} />
    </RootDocument>
  ),
  component: () => (
    <RootDocument>
      <AppShell>
        <Outlet />
      </AppShell>
    </RootDocument>
  ),
});

function RootDocument({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <html lang="en" data-theme="light">
      <head>
        <HeadContent />
      </head>
      <body className="bg-surface text-text font-sans">
        {children}
        <Scripts />
      </body>
    </html>
  );
}
