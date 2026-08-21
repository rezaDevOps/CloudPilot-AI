import base from './base.js';

/**
 * Preset for composition roots (apps/*).
 *
 * Lifts the repo-wide ban on `process.env`. That rule exists so configuration
 * cannot be read from deep inside business logic, where it makes tests
 * non-hermetic and dependencies invisible — but a composition root is precisely
 * where environment legitimately enters a process. Forbidding it here would
 * mean no layer could read configuration at all.
 *
 * The rule remains in force everywhere else, so an app must still read env once
 * and pass typed values downward rather than letting `process.env` leak into a
 * plugin or a port implementation.
 *
 * @type {import('typescript-eslint').ConfigArray}
 */
export default [
  ...base,
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-properties': 'off',
      // A CLI writes to stdout by design; that is its output, not a stray log.
      'no-console': 'off',
    },
  },
];
