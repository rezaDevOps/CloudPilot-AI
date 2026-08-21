import type { Preview } from '@storybook/react-vite';

import '../src/styles.css';

/**
 * Each story sets its own theme through `ThemeProvider`, because the theme is
 * part of the story's data rather than a Storybook control — the same
 * `RenderedWidget` the server would send, rendered the way the server said.
 */
const preview: Preview = {
  parameters: {
    layout: 'centered',
    controls: { disable: true },
  },
};

export default preview;
