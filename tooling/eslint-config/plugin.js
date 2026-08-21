import base from './base.js';

/**
 * Preset for business-capability plugins (plugins/*).
 *
 * Adds the two guarantees that make plugins portable: they are framework-free
 * and transport-free. Without mechanical enforcement these decay the first time
 * a reviewer misses an import.
 *
 * @type {import('typescript-eslint').ConfigArray}
 */
export default [
  ...base,
  {
    files: ['**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'next', 'next/*'],
              message:
                'Plugins are framework-free. Contribute declarative UiContribution descriptors instead (docs/architecture/transports.md §5).',
            },
            {
              group: [
                'express',
                'express/*',
                '@modelcontextprotocol/*',
                'graphql',
                'graphql/*',
                'fastify',
                'koa',
              ],
              message:
                'Plugins are transport-free. Declare a TransportExposure on the Operation; packages/transport performs the binding (docs/architecture/transports.md §2).',
            },
            {
              group: ['@cloudpilot/transport', '@cloudpilot/transport/*', '@cloudpilot/ui'],
              message:
                'Plugins declare exposure; they never bind it, and never import the design system.',
            },
            {
              group: ['@cloudpilot/aws', '@cloudpilot/aws/*'],
              message:
                'Plugins reach AWS only through MCP or an injected, plugin-declared port (docs/architecture/plugins.md §9).',
            },
            {
              group: ['@cloudpilot/mcp/server', '@cloudpilot/mcp/server/*'],
              message:
                'Plugins are MCP clients, never MCP servers. The server process is the sole credential holder.',
            },
            {
              group: ['@aws-sdk/*', 'aws-sdk'],
              message: 'Only packages/aws may import an AWS SDK.',
            },
          ],
        },
      ],

      // Prompts are versioned Markdown artifacts loaded via PromptRegistry.
      // This is a heuristic — it flags the multi-line template literals that
      // inlined prompts almost always take. Deliberate long strings that are
      // not prompts can be extracted to a constants module or disabled inline
      // with a justification.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TemplateLiteral[quasis.0.value.raw=/\\n[\\s\\S]{80,}/]',
          message:
            'Prompt text must live in a versioned Markdown file under prompts/ and be loaded via ctx.ai.prompts (docs/architecture/plugins.md §5).',
        },
      ],
    },
  },
];
