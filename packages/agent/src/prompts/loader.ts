import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';

import { InfrastructureError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import { PromptRegistry, type PromptSources } from './registry.js';

/**
 * Loads prompt files from disk.
 *
 * A Node-only adapter, exported from `@cloudpilot/agent/node` so it cannot be
 * pulled into a browser or edge bundle by accident. The parser and registry
 * stay pure and platform-free; only this file touches a filesystem.
 *
 * A bundled host (`apps/web`) uses build-time codegen to produce the same
 * `PromptSources` map instead, so both paths converge on identical behaviour.
 */
export async function readPromptSources(
  directory: string,
): Promise<Result<PromptSources, CloudPilotError>> {
  const sources: Record<string, string> = {};

  const walk = async (current: string): Promise<CloudPilotError | undefined> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (cause: unknown) {
      return new InfrastructureError('Cannot read prompt directory', {
        cause,
        context: { directory: current },
      });
    }

    for (const entry of entries) {
      const full = join(current, entry.name);

      if (entry.isDirectory()) {
        const failure = await walk(full);
        if (failure !== undefined) return failure;
        continue;
      }

      if (extname(entry.name) !== '.md') continue;

      try {
        sources[relative(directory, full)] = await readFile(full, 'utf8');
      } catch (cause: unknown) {
        return new InfrastructureError('Cannot read prompt file', {
          cause,
          context: { file: full },
        });
      }
    }

    return undefined;
  };

  const failure = await walk(directory);
  if (failure !== undefined) return err(failure);

  return ok(sources);
}

/** Reads and parses a directory of prompts into a registry. */
export async function loadPromptRegistry(
  directory: string,
): Promise<Result<PromptRegistry, CloudPilotError>> {
  const sources = await readPromptSources(directory);
  if (!sources.ok) return sources;

  return PromptRegistry.fromSources(sources.value);
}
