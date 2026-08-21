import library from '@cloudpilot/eslint-config/library';

/**
 * `packages/aws` is the one place an AWS SDK import is legitimate — it is the
 * anti-corruption layer. The repo-wide ban stays in force everywhere else; here
 * it is lifted, and the narrower guarantee (that no SDK type reaches the public
 * surface) is enforced by `src/surface.test.ts` instead.
 */
export default [
  ...library,
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
];
