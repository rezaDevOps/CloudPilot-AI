import type { DocumentView } from '@cloudpilot/types';
import type { ReactElement } from 'react';

import { NarrativeBlocks } from '../primitives/blocks.js';

/**
 * A long-form report.
 *
 * The download links are supplied by the server, `href` included. Building one
 * here would mean knowing an API route, which is the design system knowing
 * about transport.
 */
export function DocumentWidget({ view }: { readonly view: DocumentView }): ReactElement {
  return (
    <article className="flex h-full flex-col">
      <header className="mb-3">
        <h4 className="text-text text-base font-semibold">{view.title}</h4>
        {view.subtitle !== undefined && <p className="text-text-subtle text-xs">{view.subtitle}</p>}
      </header>

      <NarrativeBlocks blocks={view.blocks} className="flex-1" />

      {view.downloads !== undefined && view.downloads.length > 0 && (
        <footer className="border-border mt-4 flex flex-wrap gap-2 border-t pt-3">
          {view.downloads.map((download) => (
            <a
              key={download.href}
              href={download.href}
              type={download.mediaType}
              download
              className="border-border text-text-muted hover:text-text rounded-md border px-2 py-1 text-xs"
            >
              {download.label}
            </a>
          ))}
        </footer>
      )}
    </article>
  );
}
