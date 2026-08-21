import reactHooks from 'eslint-plugin-react-hooks';

import base from './base.js';

/**
 * Preset for the design system (`packages/ui`).
 *
 * `packages/ui` is a **pure rendering library**. It receives descriptors that a
 * server has already resolved — filtered by permission, sized, themed, formatted
 * — and paints them. It decides nothing.
 *
 * dependency-cruiser enforces the package graph (no plugin, no kernel, no
 * transport). These rules cover what a package graph cannot see: the identifiers
 * inside a file. Every ban below closes a way for a decision to creep back into
 * the browser, and each one has been an actual bug in some other codebase.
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

      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message:
            'The design system never fetches. It renders a RenderedWidget the host has already resolved; data loading belongs to apps/web.',
        },
        {
          name: 'XMLHttpRequest',
          message: 'The design system never fetches. See RenderedWidget.',
        },
        {
          name: 'localStorage',
          message:
            'Client-side storage is state the server does not know about. Preferences are resolved server-side and arrive as props.',
        },
        {
          name: 'sessionStorage',
          message: 'Client-side storage is state the server does not know about.',
        },
        {
          name: 'process',
          message:
            'Configuration is a server concern. A component that reads configuration is a component that decides feature availability.',
        },
      ],

      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message: 'Configuration is resolved server-side and arrives as props.',
        },
        {
          object: 'window',
          property: 'localStorage',
          message: 'Client-side storage is state the server does not know about.',
        },
        {
          object: 'document',
          property: 'cookie',
          message:
            'Reading a cookie in a component is reading a credential or a preference the server should have resolved.',
        },
      ],

      'no-restricted-syntax': [
        'error',
        {
          // `dangerouslySetInnerHTML` is how model-generated narrative becomes an
          // XSS vector. Narrative arrives as structured blocks precisely so this
          // is never needed.
          selector: 'JSXAttribute[name.name="dangerouslySetInnerHTML"]',
          message:
            'Narrative content arrives as structured blocks, never markup. There is nothing here that needs raw HTML.',
        },
        {
          // A permission check in the browser is a suggestion, not a control.
          selector:
            'MemberExpression[property.name=/^(permissions|grantedPermissions|isAuthorized|hasPermission|canAccess)$/]',
          message:
            'Authorization is decided server-side. A widget reaching this package is already one the viewer may see.',
        },
      ],
    },
  },

  {
    // Stories and the visual host construct fixtures and mount a root, which the
    // component rules would otherwise flag.
    files: ['**/stories/**', '**/visual/**', '**/*.test.tsx'],
    rules: {
      'no-restricted-syntax': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },
];
