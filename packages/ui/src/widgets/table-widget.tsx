import type { TableView } from '@cloudpilot/types';
import type { ReactElement } from 'react';

import { DataTable } from '../primitives/data-table.js';
import { EmptyState } from '../primitives/states.js';

/**
 * Rows the server has already ordered and formatted.
 *
 * A table with no rows renders the empty surface rather than a bare header. That
 * is presentation, not a decision about the data: the host still owns the
 * distinction between "no rows" and "not permitted", and the latter never
 * reaches the browser at all.
 */
export function TableWidget({ view }: { readonly view: TableView }): ReactElement {
  if (view.rows.length === 0) {
    return <EmptyState message={view.caption ?? 'No rows for this period'} />;
  }

  return <DataTable columns={view.columns} rows={view.rows} caption={view.caption} />;
}
