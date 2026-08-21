import type { ModelAlias } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { parsePrompt } from './parser.js';
import type { ModelCapabilities } from './prompt.js';
import { PromptRegistry } from './registry.js';

function source(overrides: { frontmatter?: string; body?: string } = {}): string {
  return `---
${
  overrides.frontmatter ??
  `id: finops.weekly-cost-summary
version: 1
description: Summarises a weekly AWS cost report
model:
  alias: reasoning
  temperature: 0.2
  maxTokens: 2000
variables:
  - name: reportMarkdown
    type: string
    required: true
  - name: periodLabel
    type: string
    required: true`
}
---

${
  overrides.body ??
  `## System
You are a FinOps analyst.

## User
Analyse the report for {{periodLabel}}:

{{reportMarkdown}}`
}
`;
}

/** Extracts the `problems` array a validation failure carries. */
function problemsOf(result: { ok: boolean; error?: { context: Record<string, unknown> } }): string {
  if (result.ok || result.error === undefined) return '';
  return (result.error.context['problems'] as string[] | undefined)?.join(' ; ') ?? '';
}

function parse(text: string) {
  const result = parsePrompt(text);
  if (!result.ok) throw new Error(`fixture is invalid: ${result.error.message}`);
  return result.value;
}

describe('parsing', () => {
  it('parses frontmatter and body', () => {
    const prompt = parse(source());

    expect(prompt.id).toBe('finops.weekly-cost-summary');
    expect(prompt.version).toBe(1);
    expect(prompt.metadata.model.alias).toBe('reasoning');
    expect(prompt.metadata.model.temperature).toBe(0.2);
  });

  it('splits System and User sections', () => {
    const rendered = parse(source()).render({
      reportMarkdown: '| EC2 | $100 |',
      periodLabel: 'week 31',
    });

    expect(rendered.ok && rendered.value.system).toBe('You are a FinOps analyst.');
    expect(rendered.ok && rendered.value.user).toContain('week 31');
  });

  it('treats a body with no headings entirely as the user message', () => {
    // Forcing ceremony on a simple prompt would make the format tedious for no
    // gain. Frontmatter declares no variables, so the body stands alone.
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: A minimal prompt
model:
  alias: fast`,
        body: 'Just answer the question.',
      }),
    );
    const rendered = prompt.render();

    expect(rendered.ok && rendered.value.system).toBeUndefined();
    expect(rendered.ok && rendered.value.user).toBe('Just answer the question.');
  });

  it('rejects a file with no frontmatter', () => {
    expect(parsePrompt('# Just markdown').ok).toBe(false);
  });

  it('rejects malformed YAML frontmatter', () => {
    const result = parsePrompt('---\nid: [unclosed\n---\n\nbody');
    expect(result.ok).toBe(false);
  });

  it('rejects frontmatter missing a required field', () => {
    const result = parsePrompt(source({ frontmatter: 'id: a.b\nversion: 1' }));
    expect(result.ok).toBe(false);
  });

  it('rejects an empty body', () => {
    const result = parsePrompt(
      '---\nid: a.b\nversion: 1\ndescription: d\nmodel:\n  alias: fast\n---\n',
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a System section with no User section', () => {
    // Instructions with nothing to act on.
    const result = parsePrompt(source({ body: '## System\nYou are helpful.' }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('no User section');
  });

  it.each([['FinOps.Summary'], ['1finops'], ['fin ops']])('rejects the prompt id %s', (id) => {
    const result = parsePrompt(
      source({ frontmatter: `id: ${id}\nversion: 1\ndescription: d\nmodel:\n  alias: fast` }),
    );
    expect(result.ok).toBe(false);
  });

  it('reports the origin so a bad file is identifiable', () => {
    const result = parsePrompt('not a prompt', 'finops/weekly.v1.md');
    expect(!result.ok && result.error.context).toMatchObject({ origin: 'finops/weekly.v1.md' });
  });

  it('names a logical model alias, never a vendor model id', () => {
    // Prompts would otherwise become the place vendor ids leak back in, undoing
    // the provider-agnosticism LLMPort establishes.
    expect(parse(source()).metadata.model.alias).toBe('reasoning');
  });
});

describe('variable validation', () => {
  it('renders when every required variable is supplied', () => {
    const rendered = parse(source()).render({
      reportMarkdown: 'table',
      periodLabel: 'week 31',
    });

    expect(rendered.ok).toBe(true);
  });

  it('rejects a missing required variable', () => {
    const rendered = parse(source()).render({ reportMarkdown: 'table' });

    expect(rendered.ok).toBe(false);
    expect(problemsOf(rendered)).toContain('periodLabel');
  });

  it('rejects an unknown variable, which is almost always a typo', () => {
    // Ignoring it would leave `{{reportMarkdown}}` unfilled and produce a
    // subtly wrong prompt rather than a loud failure.
    const rendered = parse(source()).render({
      reportMarkdwn: 'table',
      reportMarkdown: 'table',
      periodLabel: 'week 31',
    });

    expect(rendered.ok).toBe(false);
    expect(problemsOf(rendered)).toContain('reportMarkdwn');
  });

  it('rejects a type mismatch', () => {
    const rendered = parse(source()).render({ reportMarkdown: 42, periodLabel: 'week 31' });

    expect(rendered.ok).toBe(false);
    expect(problemsOf(rendered)).toContain('expects string');
  });

  it('applies a declared default for an omitted variable', () => {
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: fast
variables:
  - name: tone
    type: string
    required: false
    default: concise`,
        body: 'Answer in a {{tone}} way.',
      }),
    );

    const rendered = prompt.render();
    expect(rendered.ok && rendered.value.user).toBe('Answer in a concise way.');
  });

  it('accepts any JSON-safe value for a json variable', () => {
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: fast
variables:
  - name: data
    type: json
    required: true`,
        body: 'Data:\n{{data}}',
      }),
    );

    const rendered = prompt.render({ data: { total: 42 } });
    expect(rendered.ok && rendered.value.user).toContain('"total": 42');
  });

  it('reports every problem at once rather than one per attempt', () => {
    const rendered = parse(source()).render({ unknown: 'x' });
    const problems = rendered.ok ? [] : (rendered.error.context['problems'] as string[]);

    expect(problems.length).toBeGreaterThanOrEqual(3);
  });
});

describe('rendering validation', () => {
  it('rejects a body referencing a variable the frontmatter never declared', () => {
    // The backstop. Every other check passes, and `{{sneaky}}` would otherwise
    // reach the model as literal text — the most common prompt bug there is.
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: fast`,
        body: 'Analyse {{sneaky}}.',
      }),
    );

    const rendered = prompt.render();

    expect(rendered.ok).toBe(false);
    expect(rendered.ok ? [] : rendered.error.context['unfilled']).toEqual(['sneaky']);
  });

  it('tolerates whitespace inside placeholders', () => {
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: fast
variables:
  - name: name
    type: string
    required: true`,
        body: 'Hello {{  name  }}.',
      }),
    );

    const rendered = prompt.render({ name: 'Ada' });
    expect(rendered.ok && rendered.value.user).toBe('Hello Ada.');
  });

  it('substitutes every occurrence of a repeated variable', () => {
    const prompt = parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: fast
variables:
  - name: name
    type: string
    required: true`,
        body: '{{name}} and {{name}}',
      }),
    );

    const rendered = prompt.render({ name: 'Ada' });
    expect(rendered.ok && rendered.value.user).toBe('Ada and Ada');
  });

  it('carries model settings into the rendered prompt', () => {
    const rendered = parse(source()).render({ reportMarkdown: 'x', periodLabel: 'y' });

    expect(rendered.ok && rendered.value).toMatchObject({
      promptId: 'finops.weekly-cost-summary',
      promptVersion: 1,
      model: 'reasoning',
      temperature: 0.2,
      maxTokens: 2000,
    });
  });
});

describe('model compatibility', () => {
  const capable: ModelCapabilities = {
    alias: 'reasoning' as ModelAlias,
    supportsToolUse: true,
    supportsStructuredOutput: true,
    contextTokens: 200_000,
  };

  function withCompatibility(compatibility: string) {
    return parse(
      source({
        frontmatter: `id: a.b
version: 1
description: d
model:
  alias: reasoning
compatibility:
${compatibility}`,
        body: 'Do the thing.',
      }),
    );
  }

  it('accepts a capable model', () => {
    expect(withCompatibility('  requiresToolUse: true').checkCompatibility(capable).ok).toBe(true);
  });

  it('rejects a model that cannot use tools when the prompt requires it', () => {
    // The failure this prevents is the worst kind: the model does not error, it
    // narrates the tool call it would have made and an agent treats that as an
    // answer.
    const result = withCompatibility('  requiresToolUse: true').checkCompatibility({
      ...capable,
      supportsToolUse: false,
    });

    expect(result.ok).toBe(false);
    expect(problemsOf(result)).toContain('tool use');
  });

  it('rejects a model without structured output when required', () => {
    const result = withCompatibility('  requiresStructuredOutput: true').checkCompatibility({
      ...capable,
      supportsStructuredOutput: false,
    });

    expect(result.ok).toBe(false);
  });

  it('rejects a context window smaller than the prompt needs', () => {
    const result = withCompatibility('  minContextTokens: 100000').checkCompatibility({
      ...capable,
      contextTokens: 8_000,
    });

    expect(result.ok).toBe(false);
  });

  it('rejects a model outside an explicit supported list', () => {
    const result = withCompatibility('  supportedModels: [reasoning]').checkCompatibility({
      ...capable,
      alias: 'fast' as ModelAlias,
    });

    expect(result.ok).toBe(false);
  });

  it('rejects an explicitly incompatible model even if otherwise capable', () => {
    // An explicit exclusion outranks a permissive allow-list.
    const result = withCompatibility(
      '  supportedModels: [reasoning, fast]\n  incompatibleModels: [fast]',
    ).checkCompatibility({ ...capable, alias: 'fast' as ModelAlias });

    expect(result.ok).toBe(false);
    expect(problemsOf(result)).toContain('incompatible');
  });

  it('places no restriction when no compatibility is declared', () => {
    expect(parse(source()).checkCompatibility({ ...capable, alias: 'fast' as ModelAlias }).ok).toBe(
      true,
    );
  });

  it('reports every incompatibility at once', () => {
    const result = withCompatibility(
      '  requiresToolUse: true\n  requiresStructuredOutput: true\n  minContextTokens: 100000',
    ).checkCompatibility({
      alias: 'fast' as ModelAlias,
      supportsToolUse: false,
      supportsStructuredOutput: false,
      contextTokens: 4_000,
    });

    const problems = result.ok ? [] : (result.error.context['problems'] as string[]);
    expect(problems).toHaveLength(3);
  });
});

describe('registry and versioning', () => {
  const v1 = source({
    frontmatter: `id: finops.summary
version: 1
description: First version
model:
  alias: reasoning`,
    body: 'Version one.',
  });

  const v2 = source({
    frontmatter: `id: finops.summary
version: 2
description: Second version
model:
  alias: reasoning`,
    body: 'Version two.',
  });

  it('builds from sources', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'b.md': v2 });
    expect(registry.ok && registry.value.size).toBe(2);
  });

  it('retains every version, so a rollback is a config change not a redeploy', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'b.md': v2 });
    if (!registry.ok) throw new Error('registry failed to build');

    expect(registry.value.versionsOf('finops.summary')).toEqual([1, 2]);
    expect(registry.value.get('finops.summary', 1).ok).toBe(true);
  });

  it('resolves an exact pinned version', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'b.md': v2 });
    if (!registry.ok) throw new Error('registry failed to build');

    const pinned = registry.value.get('finops.summary', 1);
    expect(pinned.ok && pinned.value.metadata.description).toBe('First version');
  });

  it('resolves the highest version for tooling', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'b.md': v2 });
    if (!registry.ok) throw new Error('registry failed to build');

    const latest = registry.value.latest('finops.summary');
    expect(latest.ok && latest.value.version).toBe(2);
  });

  it('lists available versions when a pinned one is missing', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1 });
    if (!registry.ok) throw new Error('registry failed to build');

    const missing = registry.value.get('finops.summary', 7);
    expect(!missing.ok && missing.error.context).toMatchObject({ availableVersions: [1] });
  });

  it('rejects two files claiming the same id and version', () => {
    // Last-write-wins would make which file is actually running arbitrary.
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'duplicate.md': v1 });

    expect(registry.ok).toBe(false);
    expect(!registry.ok && registry.error.code).toBe('CONFLICT');
  });

  it('fails on the first invalid prompt rather than skipping it', () => {
    // A skipped prompt surfaces later as a missing-prompt error at the moment
    // an agent needs it — harder to diagnose and worse timed.
    const registry = PromptRegistry.fromSources({ 'good.md': v1, 'bad.md': 'not a prompt' });
    expect(registry.ok).toBe(false);
  });

  it('reports an unknown prompt', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1 });
    if (!registry.ok) throw new Error('registry failed to build');

    expect(registry.value.latest('nope.missing').ok).toBe(false);
  });

  it('lists descriptors without exposing bodies', () => {
    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'b.md': v2 });
    if (!registry.ok) throw new Error('registry failed to build');

    const listed = registry.value.list();
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ id: 'finops.summary', version: 1, model: 'reasoning' });
    expect(listed[0]).not.toHaveProperty('user');
  });

  it('scopes prompts to one plugin namespace', () => {
    const other = source({
      frontmatter: `id: security.scan
version: 1
description: Other plugin
model:
  alias: fast`,
      body: 'Scan.',
    });

    const registry = PromptRegistry.fromSources({ 'a.md': v1, 'c.md': other });
    if (!registry.ok) throw new Error('registry failed to build');

    const scoped = registry.value.scopedTo('finops');
    expect(scoped.list().map((entry) => entry.id)).toEqual(['finops.summary']);
  });

  it('marks a deprecated version without making it unloadable', () => {
    const deprecated = source({
      frontmatter: `id: finops.summary
version: 1
description: Old
model:
  alias: reasoning
deprecated: Superseded by version 2`,
      body: 'Old.',
    });

    const registry = PromptRegistry.fromSources({ 'a.md': deprecated });
    if (!registry.ok) throw new Error('registry failed to build');

    const prompt = registry.value.get('finops.summary', 1);
    expect(prompt.ok && prompt.value.descriptor().deprecated).toBe('Superseded by version 2');
  });
});
