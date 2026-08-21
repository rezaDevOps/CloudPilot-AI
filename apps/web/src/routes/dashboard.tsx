import { createServerFn } from '@tanstack/react-start';
import { createFileRoute } from '@tanstack/react-router';
import { WidgetGrid } from '@cloudpilot/ui';
import type { RenderedSlot } from '@cloudpilot/types';

import type { SlotResponse } from '../dashboard-contract.js';
import type { ReactElement } from 'react';

import { PageError } from '../components/page-error.js';

/**
 * The dashboard.
 *
 * Server-rendered from an already-resolved model. There is no client-side
 * fetching: the loader runs on the server, where the principal, the tenant and
 * the registries already are, and the browser receives widgets it is authorized
 * to see with their data already display-ready.
 *
 * The route contains no business logic — it calls one server function and hands
 * the result to a component. Everything that decides anything happens below the
 * BFF.
 */

/**
 * The server boundary.
 *
 * `createServerFn` guarantees this body never enters the client bundle, which is
 * what keeps the composition root — and with it the plugin, the cloud adapter
 * and the credentials they would use — off the browser's side of the wire.
 */
const loadDashboard = createServerFn({ method: 'GET' }).handler(async () => {
  // Imported inside the handler so the composition root — and with it the
  // plugin, the cloud adapter and any credential they would use — is reachable
  // only from code the client bundle never sees.
  const { getCookies, getRequest } = await import('@tanstack/react-start/server');
  const { loadSlot } = await import('../server/dashboard.js');

  const request = getRequest();

  return await loadSlot(
    {
      // A real `Headers`, flattened. The framework also offers a typed header
      // map, but it is an object of accessors rather than a record and the port
      // takes a plain one — deliberately, so the kernel never sees a framework
      // type.
      headers: Object.fromEntries(request.headers.entries()),
      cookies: getCookies(),
      url: request.url,
    },
    'dashboard',
  );
});

export const Route = createFileRoute('/dashboard')({
  // The server function's return type does not survive the RPC boundary's
  // inference, so the contract is restated here — from the shared contract
  // module, not from the server module, which a route may not import.
  loader: async (): Promise<SlotResponse> => {
    const data: unknown = await loadDashboard();
    return data as SlotResponse;
  },
  errorComponent: () => <PageError />,
  component: Dashboard,
});

function Dashboard(): ReactElement {
  const data: SlotResponse = Route.useLoaderData();

  if ('unauthenticated' in data) {
    return (
      <div role="alert" className="py-16 text-center">
        <p className="text-text text-sm font-medium">Sign in to view this dashboard</p>
      </div>
    );
  }

  return <DashboardView slot={data.slot} />;
}

function DashboardView({ slot }: { readonly slot: RenderedSlot }): ReactElement {
  if (slot.widgets.length === 0) {
    // Distinct from an error: a viewer with no granted capabilities sees an
    // empty dashboard, and the payload never named the widgets they lack.
    return (
      <div className="py-16 text-center">
        <p className="text-text-muted text-sm">No widgets are available to you yet.</p>
      </div>
    );
  }

  return <WidgetGrid slot={slot} />;
}
