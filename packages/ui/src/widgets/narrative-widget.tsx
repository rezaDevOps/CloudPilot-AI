import type { NarrativeView } from '@cloudpilot/types';
import type { ReactElement } from 'react';

import { NarrativeBlocks } from '../primitives/blocks.js';

/**
 * Model-generated prose, rendered from structured blocks.
 *
 * The attribution line is shown whenever the server sends one. Narrative that
 * came from a language model should say so, and naming the prompt version makes
 * an odd summary traceable to the exact prompt behind it.
 */
export function NarrativeWidget({ view }: { readonly view: NarrativeView }): ReactElement {
  return (
    <div className="flex h-full flex-col">
      <NarrativeBlocks blocks={view.blocks} />
      {view.attribution !== undefined && (
        <p className="text-text-subtle border-border mt-4 border-t pt-2 text-xs">
          {view.attribution}
        </p>
      )}
    </div>
  );
}
