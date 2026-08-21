import type { WidgetTheme } from '@cloudpilot/types';
import type { ReactElement, ReactNode } from 'react';

/**
 * Applies a theme that has already been chosen.
 *
 * Note what this component does *not* do: it does not read
 * `prefers-color-scheme`, it does not persist a choice, and it does not offer a
 * toggle. The theme is a resolved user preference — stored server-side, sent
 * with the page, and used by `WidgetRegistry.resolve()` to filter out widgets
 * that do not support it. A component that picked its own theme could disagree
 * with the server about which widgets should exist.
 *
 * It renders a plain element rather than a context provider deliberately: a
 * `data-theme` attribute is readable by CSS, by a screenshot harness and by a
 * server renderer alike, where context is readable only by React.
 */
export interface ThemeProviderProps {
  readonly theme: WidgetTheme;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}

export function ThemeProvider({ theme, children, className }: ThemeProviderProps): ReactElement {
  return (
    <div data-theme={theme} className={className ?? 'bg-surface text-text font-sans'}>
      {children}
    </div>
  );
}
