import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Inlines prompt Markdown into a TypeScript module.
 *
 * The `.md` files remain the only authoring surface; this exists because
 * bundlers do not ship `.md` and edge runtimes have no `fs`, so a Markdown
 * prompt would otherwise work in the CLI and vanish in the browser.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
const source = readFileSync(`${root}plugins/finops/prompts/weekly-cost-summary.v1.md`, 'utf8');

const header = `/**
 * Prompt sources, inlined at build time.
 *
 * The Markdown file under \`plugins/finops/prompts/\` is the source of truth and
 * the only thing an author edits. This module is generated from it so the same
 * prompt works in every runtime — including bundlers that do not ship \`.md\` and
 * edge environments with no \`fs\`.
 *
 * Regenerate with: pnpm --filter @cloudpilot/web codegen:prompts
 */

`;

writeFileSync(
  fileURLToPath(new URL('../src/server/composition/prompts.ts', import.meta.url)),
  `${header}export const WEEKLY_COST_SUMMARY_V1 = ${JSON.stringify(source)};\n`,
);

console.log('Generated src/prompts.ts');
