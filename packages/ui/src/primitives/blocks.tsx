import type { NarrativeBlock } from '@cloudpilot/types';
import clsx from 'clsx';
import type { ReactElement } from 'react';

import { TONE_SOFT_SURFACE } from '../theme/tokens.js';
import { DataTable } from './data-table.js';

/**
 * Structured prose.
 *
 * Narrative content is largely model-generated. Rendering it as Markdown or HTML
 * would make an LLM's output a path into the DOM — the classic injection, with
 * the twist that the attacker's input reaches the model rather than the browser.
 * A block list has no syntax, so there is nothing to escape and no parser to get
 * wrong. React escapes the text nodes, and that is the whole defence.
 *
 * The exhaustive switch is load-bearing: adding a block kind to the contract
 * without a component here is a compile error, not a blank space in production.
 */
export interface NarrativeBlocksProps {
  readonly blocks: readonly NarrativeBlock[];
  readonly className?: string | undefined;
}

export function NarrativeBlocks({ blocks, className }: NarrativeBlocksProps): ReactElement {
  return (
    <div className={clsx('flex flex-col gap-3', className)}>
      {blocks.map((block, index) => (
        // Blocks have no identity of their own — they are a rendered sequence,
        // never reordered or edited in place — so position is the honest key.
        <Block key={index} block={block} />
      ))}
    </div>
  );
}

function Block({ block }: { readonly block: NarrativeBlock }): ReactElement {
  switch (block.kind) {
    case 'heading':
      return block.level === 2 ? (
        <h4 className="text-text text-sm font-semibold">{block.text}</h4>
      ) : (
        <h5 className="text-text-muted text-xs font-semibold tracking-wide uppercase">
          {block.text}
        </h5>
      );

    case 'paragraph':
      return <p className="text-text-muted text-sm leading-relaxed">{block.text}</p>;

    case 'list':
      return block.ordered ? (
        <ol className="text-text-muted list-decimal space-y-1 pl-5 text-sm leading-relaxed">
          {block.items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ol>
      ) : (
        <ul className="text-text-muted list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {block.items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      );

    case 'callout':
      return (
        <p className={clsx('rounded-md px-3 py-2 text-sm', TONE_SOFT_SURFACE[block.tone])}>
          {block.text}
        </p>
      );

    case 'table':
      return <DataTable columns={block.columns} rows={block.rows} />;
  }
}
