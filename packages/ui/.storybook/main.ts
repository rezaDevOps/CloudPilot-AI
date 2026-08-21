import type { StorybookConfig } from '@storybook/react-vite';

/**
 * The design-system workbench.
 *
 * Storybook renders the same catalogue the tests enumerate, so what a designer
 * reviews and what CI compares are the same set of states by construction.
 * There is no separate Storybook fixture to drift.
 */
const config: StorybookConfig = {
  stories: ['../src/**/*.stories.tsx'],
  addons: [],
  framework: { name: '@storybook/react-vite', options: {} },
  core: { disableTelemetry: true },
};

export default config;
