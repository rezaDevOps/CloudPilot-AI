import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

/**
 * Architectural rules enforced at the source level.
 *
 * Package-graph boundaries (who may import whom) are enforced separately by
 * dependency-cruiser. These rules cover what dependency-cruiser cannot see:
 * individual identifiers and literals inside a file.
 */
const architecturalRules = {
  // `process.env` may be read only inside packages/config. Everywhere else,
  // configuration arrives through dependency injection as a validated value
  // object — which is what keeps every downstream unit test hermetic.
  'no-restricted-properties': [
    'error',
    {
      object: 'process',
      property: 'env',
      message:
        'Read configuration only in packages/config. Elsewhere, inject a validated config object (see docs/architecture/README.md D-rule on configuration).',
    },
  ],

  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          group: ['@aws-sdk/*', 'aws-sdk'],
          message:
            'Only packages/aws may import an AWS SDK. It is the single anti-corruption layer; everything else consumes a port.',
        },
        {
          group: ['../../*/src/*', '**/dist/*'],
          message:
            'Import workspace packages by their package name, not by a relative or dist path.',
        },
      ],
    },
  ],

  // Console output is a delivery-layer concern. Libraries emit through LoggerPort
  // so that output is structured, correlated and redacted.
  'no-console': ['error', { allow: ['warn', 'error'] }],
};

const typeSafetyRules = {
  // The project rule is "no any". These four make it enforceable.
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',

  // Unhandled promises are the most common source of silent failure in async
  // Node services. Both of these require type information to work.
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/return-await': ['error', 'always'],

  // `verbatimModuleSyntax` in tsconfig requires imports be marked type-only
  // where applicable; this fixes them automatically.
  '@typescript-eslint/consistent-type-imports': [
    'error',
    { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
  ],
  '@typescript-eslint/consistent-type-exports': 'error',

  // A public API whose return type is inferred can change shape silently when
  // an implementation detail changes. Boundaries get explicit types.
  '@typescript-eslint/explicit-module-boundary-types': 'error',

  '@typescript-eslint/no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      ignoreRestSiblings: true,
    },
  ],

  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/prefer-readonly': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'warn',
};

/** @type {import('typescript-eslint').ConfigArray} */
export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/node_modules/**',
      '**/src/generated/**',
      '**/*.generated.ts',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: process.cwd(),
      },
    },
    rules: {
      ...architecturalRules,
      ...typeSafetyRules,
    },
  },

  // Tests exercise failure paths and intentionally construct invalid values,
  // so a narrow set of rules is relaxed — but never `no-explicit-any`.
  {
    files: ['**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', '**/test/**/*.{ts,tsx}'],
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/non-nullable-type-assertion-style': 'off',
    },
  },

  // Config files run at build time, outside the application's dependency rules.
  {
    files: ['**/*.config.{js,mjs,ts}', '**/eslint.config.mjs'],
    rules: {
      'no-restricted-properties': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },

  // Must remain last: disables every stylistic rule Prettier owns.
  prettier,
);
