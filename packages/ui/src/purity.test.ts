import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Purity, checked against the source rather than asserted in a doc comment.
 *
 * `packages/ui` is a pure rendering library. dependency-cruiser enforces the
 * package graph and ESLint bans the dangerous identifiers; this suite is the
 * third angle — it reads what is actually on disk, so a rule accidentally
 * disabled in one config does not leave the guarantee unchecked.
 *
 * Every assertion here corresponds to a way a decision could creep back into the
 * browser.
 */

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceRoot = join(packageRoot, 'src');

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) ? [path] : [];
  });
}

const files = sourceFiles(sourceRoot);
const sources = files.map((path) => ({ path, text: readFileSync(path, 'utf8') }));

/** Comments describe the rules; matching them would be self-defeating. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const code = sources.map((file) => ({ path: file.path, text: stripComments(file.text) }));

describe('the design system imports nothing it should not', () => {
  it('has exactly one CloudPilot dependency, and it is the type-only root', () => {
    // `@cloudpilot/types` compiles to an empty ES module, so this costs a browser
    // bundle nothing. Any other platform package would drag runtime — and with it
    // the temptation to call something.
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string>
    >;

    const cloudpilotDeps = Object.keys(manifest['dependencies'] ?? {}).filter((name) =>
      name.startsWith('@cloudpilot/'),
    );

    expect(cloudpilotDeps).toEqual(['@cloudpilot/types']);
  });

  it('imports no plugin, at any depth', () => {
    // The requirement that makes the design system reusable: adding a capability
    // adds widgets, never components.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/from\s+['"]@cloudpilot\/plugin-/);
      expect(file.text, file.path).not.toMatch(/from\s+['"].*\/plugins\//);
    }
  });

  it('imports no platform runtime — kernel, transport, aws, agent, mcp, config, logging', () => {
    const forbidden =
      /from\s+['"]@cloudpilot\/(kernel|transport|aws|cloud|agent|mcp|config|logging|shared)/;

    for (const file of code) {
      expect(file.text, file.path).not.toMatch(forbidden);
    }
  });
});

describe('the browser decides nothing', () => {
  it('never fetches', () => {
    // Data arrives as a prop. A component that could load its own data would be
    // a component that decides what a viewer may see.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|axios/);
    }
  });

  it('never reads configuration', () => {
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/process\.env|import\.meta\.env/);
    }
  });

  it('never reads or writes client-side storage', () => {
    // Storage is state the server does not know about, and a preference the
    // server did not resolve is a preference `WidgetRegistry` could not filter on.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    }
  });

  it('never evaluates authorization', () => {
    // A client-side permission check is a suggestion. Filtering happens in
    // `WidgetRegistry.resolve()`, server-side, before a descriptor is serialised.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(
        /\b(hasPermission|isAuthorized|canAccess|grantedPermissions)\b/,
      );
      expect(file.text, file.path).not.toMatch(/\.permissions\b/);
    }
  });

  it('never chooses a theme for itself', () => {
    // The theme is a resolved preference. A component reading the OS preference
    // could disagree with the server about which widgets should exist at all.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/prefers-color-scheme|matchMedia/);
    }
  });

  it('never reads a clock', () => {
    // A browser clock disagrees with the server's, drifts while a tab sits open,
    // and makes a screenshot baseline unreproducible. Timestamps arrive formatted.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(
        /Date\.now|new Date\(|Intl\.(DateTime|Number)Format/,
      );
    }
  });

  it('never sets raw HTML', () => {
    // The narrative path is model-generated; markup here would make an LLM's
    // output an injection vector.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    }
  });
});

describe('formatting stays on the server', () => {
  it('contains no currency or percentage formatting', () => {
    // Every displayed string arrives display-ready. A `toFixed` here would mean
    // the browser had opinions about a locale it was never told.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/toFixed\(|toLocaleString|currency:/);
    }
  });

  it('sorts nothing that the server ordered', () => {
    // Re-sorting would be a second opinion on a question with one answer — and
    // would require parsing the strings the server carefully formatted.
    for (const file of code) {
      expect(file.text, file.path).not.toMatch(/\.sort\(/);
    }
  });
});

describe('the suite itself is honest', () => {
  it('actually found the source files', () => {
    // A glob that silently matched nothing would make every assertion above pass
    // vacuously — the failure mode these checks are most vulnerable to.
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((path) => path.endsWith('widget-renderer.tsx'))).toBe(true);
  });

  it('strips comments before matching, so prose about a rule is not a violation', () => {
    expect(stripComments('// fetch( me\nconst a = 1;')).not.toContain('fetch(');
    expect(stripComments('/* localStorage */\nconst b = 2;')).not.toContain('localStorage');
  });
});
