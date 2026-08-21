import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Enforces the anti-corruption boundary mechanically.
 *
 * Every other statement about this package being an ACL is a claim in a comment.
 * This suite is the proof: it reads the emitted type declarations and fails if
 * any AWS SDK type reaches them.
 *
 * Declarations are the right thing to inspect because they *are* the package's
 * contract. A gateway could import an SDK type freely inside a function body
 * without leaking anything; the leak happens the moment that type appears in an
 * exported signature, and that is exactly what `.d.ts` records.
 *
 * The suite runs against `dist/`, so it requires a build first — which the
 * Turbo pipeline guarantees via `test` depending on `^build`.
 */

// `fileURLToPath`, not `.pathname`: the latter percent-encodes characters such
// as the spaces in this checkout path, producing a directory that does not exist.
const DIST = fileURLToPath(new URL('../dist', import.meta.url));

/**
 * Removes comments before scanning.
 *
 * Without this the suite flags its own documentation: a doc comment that
 * *explains* the boundary — "declared structurally rather than importing
 * `CostExplorerClient`" — is the opposite of a violation, yet a naive substring
 * search cannot tell the two apart. Only declared types can leak, so only
 * declarations are inspected.
 */
function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/.*$/gm, '');
}

function collectDeclarations(directory: string): readonly string[] {
  const found: string[] = [];

  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.endsWith('.d.ts')) found.push(full);
    }
  };

  walk(directory);
  return found;
}

describe('anti-corruption boundary', () => {
  const declarations = collectDeclarations(DIST);

  it('emits declarations to inspect', () => {
    // Guards against the suite silently passing because the build produced
    // nothing — a green test over an empty set proves nothing.
    expect(declarations.length).toBeGreaterThan(0);
  });

  it.each(['@aws-sdk', 'aws-sdk', '@smithy'])(
    'never references %s in any emitted declaration',
    (forbidden) => {
      const offenders = declarations.filter((file) =>
        stripComments(readFileSync(file, 'utf8')).includes(forbidden),
      );

      expect(
        offenders.map((file) => file.slice(DIST.length + 1)),
        `${forbidden} leaked into the public type surface`,
      ).toEqual([]);
    },
  );

  it('never names an SDK exception class in a declaration', () => {
    // Exceptions are the subtlest leak: a caller doing `instanceof
    // ThrottlingException` would grow a hard dependency on the vendor taxonomy
    // that no import graph would reveal.
    const sdkExceptions = [
      'ThrottlingException',
      'ServiceException',
      'AccessDeniedException',
      'ValidationException',
      'DataUnavailableException',
      'ModelNotReadyException',
      'CostExplorerServiceException',
      'BedrockRuntimeServiceException',
    ];

    const offenders = declarations.flatMap((file) => {
      const content = stripComments(readFileSync(file, 'utf8'));
      return sdkExceptions
        .filter((name) => content.includes(name))
        .map((name) => `${file.slice(DIST.length + 1)}: ${name}`);
    });

    expect(offenders).toEqual([]);
  });

  it('never names an SDK command or client in a declaration', () => {
    const sdkTypes = [
      'CostExplorerClient',
      'GetCostAndUsageCommand',
      'GetCostAndUsageCommandOutput',
      'BedrockRuntimeClient',
      'ConverseCommand',
      'ConverseCommandOutput',
      'ConverseStreamCommand',
      'ContentBlock',
      'ResultByTime',
      'MetricValue',
    ];

    const offenders = declarations.flatMap((file) => {
      const content = stripComments(readFileSync(file, 'utf8'));
      return sdkTypes
        .filter((name) => content.includes(name))
        .map((name) => `${file.slice(DIST.length + 1)}: ${name}`);
    });

    expect(offenders).toEqual([]);
  });

  it('confines SDK imports to the single client-construction module', () => {
    // The import graph complement to the declaration check: SDK usage is
    // allowed, but only in one auditable place.
    const sourceDir = fileURLToPath(new URL('.', import.meta.url));
    const sources: string[] = [];

    const walk = (current: string): void => {
      for (const entry of readdirSync(current)) {
        const full = join(current, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) sources.push(full);
      }
    };
    walk(sourceDir);

    const importers = sources
      .filter((file) => stripComments(readFileSync(file, 'utf8')).includes("from '@aws-sdk/"))
      .map((file) => file.slice(sourceDir.length));

    expect(importers).toEqual(['clients.ts']);
  });
});
