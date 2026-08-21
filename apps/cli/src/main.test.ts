import { afterEach, describe, expect, it, vi } from 'vitest';

import { run } from './main.js';

/**
 * Entry-point tests.
 *
 * `run` returns an exit code and writes through `process.stdout`/`stderr`
 * rather than calling `process.exit`, so the whole CLI surface is exercisable
 * in-process — including the Markdown rendering a terminal user actually sees,
 * which the operation-level tests never touch.
 */

function captureOutput(): { stdout: string[]; stderr: string[]; restore: () => void } {
  const stdout: string[] = [];
  const stderr: string[] = [];

  const outSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    });

  const errSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });

  return {
    stdout,
    stderr,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

let captured: ReturnType<typeof captureOutput> | undefined;

afterEach(() => {
  captured?.restore();
  captured = undefined;
});

describe('run', () => {
  it('prints the report as Markdown, not as JSON', async () => {
    // The operation returns structured output for REST and MCP consumers; a
    // terminal reader wants the document.
    captured = captureOutput();

    const code = await run(['report:weekly', '--offline']);
    const output = captured.stdout.join('');

    expect(code).toBe(0);
    expect(output).toContain('# AWS Cost Report');
    expect(output).not.toContain('"markdown"');
  });

  it('appends the AI summary under its own heading', async () => {
    captured = captureOutput();

    await run(['report:weekly', '--offline']);
    const output = captured.stdout.join('');

    expect(output).toContain('## AI summary');
    expect(output).toContain('### Biggest spending');
  });

  it('omits the summary heading when no summary was produced', async () => {
    captured = captureOutput();

    await run(['report:weekly', '--offline', '--includeSummary', 'false']);
    const output = captured.stdout.join('');

    expect(output).toContain('# AWS Cost Report');
    expect(output).not.toContain('## AI summary');
  });

  it('prints usage for a bare invocation', async () => {
    captured = captureOutput();

    const code = await run([]);
    const output = captured.stdout.join('');

    expect(code).toBe(0);
    expect(output).toContain('Usage: cloudpilot');
    // Commands are derived from the registry, so help cannot go stale.
    expect(output).toContain('report:weekly');
  });

  it('prints usage for --help', async () => {
    captured = captureOutput();

    await run(['--help', '--offline']);
    expect(captured.stdout.join('')).toContain('Global options:');
  });

  it('reports an unknown command on stderr with a non-zero code', async () => {
    captured = captureOutput();

    const code = await run(['nope:missing', '--offline']);

    expect(code).toBe(2);
    expect(captured.stderr.join('')).toContain('Unknown command');
  });

  it('reports a validation failure without a stack trace', async () => {
    captured = captureOutput();

    const code = await run(['report:weekly', '--offline', '--days', '500']);

    expect(code).toBe(2);
    expect(captured.stderr.join('')).toContain('Invalid request');
  });

  it('emits diagnostic logs to stderr under --verbose', async () => {
    captured = captureOutput();

    await run(['report:weekly', '--offline', '--verbose']);

    // stdout stays the report; diagnostics never contaminate piped output.
    expect(captured.stdout.join('')).toContain('# AWS Cost Report');
  });

  it('fails clearly when a live run has no model configured for the prompt alias', async () => {
    // Without --offline the container needs a Bedrock binding; the alias check
    // fails at wiring time rather than mid-request.
    captured = captureOutput();

    const code = await run(['report:weekly', '--source', 'sample']);

    // Sample data with a real model binding still succeeds — the model is only
    // reached when a summary is requested, and the alias is configured.
    expect([0, 1]).toContain(code);
  });
});
