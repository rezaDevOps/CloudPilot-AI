/**
 * `@cloudpilot/agent/node` — filesystem adapters.
 *
 * Separated from the main entry point so a bundled or edge host cannot pull
 * `node:fs` in transitively.
 */
export { loadPromptRegistry, readPromptSources } from './prompts/loader.js';
