import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

import base from './base.js';

/**
 * Preset for `apps/web`.
 *
 * The web application is a composition root and a transport adapter — it decodes
 * a request, establishes identity, resolves a tenant, invokes an operation and
 * encodes a response. Business behaviour lives below it, and the browser is an
 * untrusted presentation layer.
 *
 * dependency-cruiser enforces the package graph. These rules cover what a graph
 * cannot see: which *files within the app* may reach for a plugin, a credential
 * or the environment.
 *
 * @type {import('typescript-eslint').ConfigArray}
 */
export default [
  ...base,

  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,

      // The composition root is exempted below. Everywhere else in a web app,
      // reading the environment is how a route acquires a hidden dependency and
      // a test stops being hermetic.
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Only src/server/composition may read the environment. Elsewhere, take PlatformConfig as an argument.',
        },
      ],

      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@cloudpilot/plugin-*', '@cloudpilot/aws'],
              message:
                'Only src/server/composition may bind a plugin or a cloud adapter. A route that imports one has business logic in it.',
            },
            {
              group: ['@aws-sdk/*', 'aws-sdk'],
              message: 'The web application never speaks to a cloud SDK. It invokes operations.',
            },
            {
              group: ['@modelcontextprotocol/*', '@cloudpilot/mcp/server'],
              message: 'MCP internals are not a web concern.',
            },
          ],
        },
      ],

      'no-restricted-syntax': [
        'error',
        {
          selector: 'JSXAttribute[name.name="dangerouslySetInnerHTML"]',
          message:
            'Widget content arrives as structured blocks, never markup — see docs/architecture/ui.md.',
        },
      ],
    },
  },

  {
    // The composition root is the one place the environment legitimately enters
    // a process, and the one place a plugin is bound. That is what a composition
    // root *is*; making it an exception here is what keeps it the only one.
    files: ['src/server/composition/**/*.ts'],
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@aws-sdk/*', 'aws-sdk'],
              message: 'Even the composition root binds packages/aws, never an SDK directly.',
            },
          ],
        },
      ],
    },
  },

  {
    // The production launcher is plain JavaScript on purpose: an entry point
    // that needs its own build step is an entry point that can fail to build.
    // Type-aware rules require membership of the TypeScript project, so they are
    // switched off for it wholesale rather than one at a time.
    files: ['*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      ...tseslint.configs.disableTypeChecked.languageOptions,
      parserOptions: { projectService: false, project: null },
      // Node 22 globals, declared explicitly. Without type information the
      // linter cannot infer them, and `no-undef` would flag `process`, `URL`,
      // `Response` and the rest of the runtime this file is written against.
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        Request: 'readonly',
        Response: 'readonly',
        fetch: 'readonly',
      },
    },
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      'no-restricted-properties': 'off',
    },
  },

  {
    files: ['**/*.test.{ts,tsx}', 'tests/**/*.{ts,tsx}', '*.config.ts'],
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-imports': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },
];
