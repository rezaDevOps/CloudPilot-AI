import base from './base.js';

/**
 * Preset for platform library packages (packages/*).
 *
 * Identical to the base config today. It exists as a distinct entry point so
 * library-only rules can be added later without every package editing its
 * eslint.config.mjs — the same open/closed reasoning applied to tooling.
 *
 * @type {import('typescript-eslint').ConfigArray}
 */
export default base;
