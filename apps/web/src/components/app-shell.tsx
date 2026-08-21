import type { ReactElement, ReactNode } from 'react';

/** Chrome only. Nothing here loads data or decides what a viewer may see. */
export function AppShell({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <div className="min-h-screen">
      <header className="border-border border-b">
        <div className="mx-auto flex max-w-6xl items-baseline gap-3 px-6 py-4">
          <span className="text-text text-base font-semibold">CloudPilot AI</span>
          <span className="text-text-subtle text-xs">AWS Operations Copilot</span>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-6">{children}</main>
    </div>
  );
}
