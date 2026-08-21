import type { TableColumn, TableRow } from '@cloudpilot/types';
import clsx from 'clsx';
import type { ReactElement } from 'react';

/**
 * A table of already-formatted strings.
 *
 * Every cell arrives as text. There is no formatter, no sort and no comparator
 * here — sorting a column would mean knowing which values are numbers, which
 * means parsing the strings the server carefully formatted, which is exactly the
 * decision this layer must not make. The server sends rows in the order they
 * should appear.
 */
export interface DataTableProps {
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  readonly caption?: string | undefined;
  readonly className?: string | undefined;
}

export function DataTable({ columns, rows, caption, className }: DataTableProps): ReactElement {
  return (
    <div className={clsx('overflow-x-auto', className)}>
      <table className="w-full border-collapse text-sm">
        {caption !== undefined && (
          <caption className="text-text-subtle pb-2 text-left text-xs">{caption}</caption>
        )}
        <thead>
          <tr className="border-border border-b">
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={clsx(
                  'text-text-subtle py-2 text-xs font-medium',
                  // Numeric columns never wrap; a label column may, because a
                  // service name is long and a card is narrow. Without this the
                  // last column is pushed out of the card and silently clipped.
                  column.align === 'end' ? 'pl-3 text-right whitespace-nowrap' : 'pr-3 text-left',
                )}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-border/60 border-b last:border-0">
              {columns.map((column) => (
                <td
                  key={column.key}
                  className={clsx(
                    'py-2',
                    column.align === 'end'
                      ? 'pl-3 text-right tabular-nums whitespace-nowrap'
                      : 'pr-3 text-left',
                    column.emphasis === true ? 'text-text font-medium' : 'text-text-muted',
                    row.muted === true && 'text-text-subtle italic',
                  )}
                >
                  {/* A column the server did not send a cell for renders blank
                      rather than "undefined". */}
                  {row.cells[column.key] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
