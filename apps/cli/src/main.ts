import { knownVariables, loadConfig, unrecognisedVariables } from '@cloudpilot/config';
import { createCliRunner, renderHelp } from '@cloudpilot/transport';

import type { JsonValue } from '@cloudpilot/types';

import { createContainer, type DataSource } from './container.js';

/**
 * The CloudPilot CLI.
 *
 * A thin composition root: it parses argv, builds the container, and hands the
 * invocation to `@cloudpilot/transport`'s CLI binding. Every command is an
 * operation contributed by a plugin, so adding a capability adds commands here
 * without this file changing.
 */

interface ParsedArgs {
  readonly command: string;
  readonly rest: readonly string[];
  readonly help: boolean;
  readonly source: DataSource;
  readonly offlineSummary: boolean;
  readonly verbose: boolean;
  /** Config paths a CLI flag overrides. */
  readonly overrides: Readonly<Record<string, JsonValue>>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));

  const valueOf = (name: string, fallback: string): string => {
    const inline = argv.find((arg) => arg.startsWith(`--${name}=`));
    if (inline !== undefined) return inline.slice(`--${name}=`.length);

    const index = argv.indexOf(`--${name}`);
    const next = index === -1 ? undefined : argv[index + 1];
    return next !== undefined && !next.startsWith('--') ? next : fallback;
  };

  // `--offline` implies sample data: asking for live AWS costs without
  // credentials would fail confusingly, and offline is what a first run wants.
  const offline = flags.has('--offline');
  const source = (offline ? 'sample' : valueOf('source', 'sample')) as DataSource;
  const regionFlag = argv.some((arg) => arg === '--region' || arg.startsWith('--region='))
    ? valueOf('region', '')
    : undefined;

  // Resolved once so the help flag and the command cannot disagree: bare
  // `cloudpilot` used to default the command to `help` while leaving the flag
  // false, which sent it through the runner and printed "Unknown command: help".
  const command = positional[0] ?? 'help';

  return {
    command,
    // Flags consumed by the container are stripped so the operation sees only
    // its own inputs.
    rest: argv.filter((arg) => !isContainerFlag(arg, argv)),
    help: flags.has('--help') || flags.has('-h') || command === 'help',
    source,
    offlineSummary: offline,
    verbose: flags.has('--verbose'),
    // CLI flags override the environment, which is what a `--region` on the
    // command line is for.
    overrides: {
      ...(regionFlag === undefined ? {} : { 'aws.region': regionFlag }),
      // A local operator run is permitted to be permissive; `loadConfig`
      // refuses this combination in production regardless of what is passed.
      'security.allowInsecureLocalAuth': true,
    },
  };
}

const CONTAINER_FLAGS = ['--source', '--region', '--offline', '--verbose', '--help', '-h'];

function isContainerFlag(arg: string, argv: readonly string[]): boolean {
  if (CONTAINER_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return true;

  // The value following a container flag belongs to it, not to the operation.
  const index = argv.indexOf(arg);
  const previous = index > 0 ? argv[index - 1] : undefined;
  return previous !== undefined && CONTAINER_FLAGS.includes(previous) && !arg.startsWith('--');
}

export async function run(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);

  // Configuration is validated once, here, before anything is constructed. A
  // bad value fails at startup with the offending variable named rather than
  // surfacing as a runtime error later.
  const config = loadConfig({ overrides: parsed.overrides });
  if (!config.ok) {
    process.stderr.write(`${config.error.message}\n`);
    for (const issue of (config.error.context['issues'] as string[] | undefined) ?? []) {
      process.stderr.write(`  - ${issue}\n`);
    }
    return 1;
  }

  // A typo in a deployment variable is otherwise completely silent.
  for (const unknown of unrecognisedVariables(process.env)) {
    process.stderr.write(`Warning: ${unknown} is not a variable CloudPilot reads\n`);
  }

  const container = await createContainer({
    source: parsed.source,
    config: config.value,
    offlineSummary: parsed.offlineSummary,
    verbose: parsed.verbose,
  });
  if (!container.ok) {
    process.stderr.write(`${container.error.message}\n`);
    if (parsed.verbose) {
      process.stderr.write(`${JSON.stringify(container.error.context, null, 2)}\n`);
    }
    return 1;
  }

  if (parsed.help) {
    process.stdout.write(usage(renderHelp(container.value.registry)));
    return 0;
  }

  const runCommand = createCliRunner({
    registry: container.value.registry,
    dispatcher: container.value.dispatcher,
    principal: container.value.principal,
  });

  const result = await runCommand({
    command: parsed.command,
    argv: parsed.rest.filter((arg) => arg !== parsed.command),
  });

  if (result.stdout.length > 0) process.stdout.write(renderReport(result.stdout));
  if (result.stderr.length > 0) process.stderr.write(result.stderr);

  return result.exitCode;
}

/**
 * Prints the report as Markdown rather than as JSON.
 *
 * The operation returns structured output because REST and MCP consumers need
 * it; a terminal reader wants the document. Rendering here keeps the operation
 * honest about its contract while giving the CLI the presentation it should
 * have.
 */
function renderReport(stdout: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return stdout;
  }

  if (typeof payload !== 'object' || payload === null) return stdout;

  const report = payload as { markdown?: unknown; summary?: unknown };
  if (typeof report.markdown !== 'string') return stdout;

  const sections = [report.markdown.trimEnd()];

  if (typeof report.summary === 'string' && report.summary.length > 0) {
    // No blank element: join already inserts the separating newlines.
    sections.push('---', '## AI summary', report.summary.trim());
  }

  return `${sections.join('\n\n')}\n`;
}

function usage(commands: string): string {
  return [
    'CloudPilot AI — AWS Operations Copilot',
    '',
    'Usage: cloudpilot <command> [options]',
    '',
    commands.trimEnd(),
    '',
    'Global options:',
    '  --source aws|sample   Where cost data comes from (default: sample)',
    '  --offline             Sample data and a scripted summary; needs no credentials',
    '  --region <region>     AWS region (default: $AWS_REGION or us-east-1)',
    '  --verbose             Print diagnostic detail to stderr',
    '  --help                Show this message',
    '',
    'Environment:',
    ...knownVariables().map((entry) => `  ${entry.variable.padEnd(38)}${entry.path}`),
    '',
    'Examples:',
    '  cloudpilot report:weekly --offline',
    '  cloudpilot report:weekly --source aws --region eu-west-1',
    '  cloudpilot report:weekly --offline --days 30 --compareToPrevious false',
    '',
  ].join('\n');
}

/* v8 ignore start -- process bootstrap; exercised by running the binary, not in-process */
// Entry point. Guarded so importing this module in a test does not run the CLI.
if (
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')
) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((cause: unknown) => {
      process.stderr.write(`Unexpected failure: ${String(cause)}\n`);
      process.exitCode = 1;
    });
}
/* v8 ignore stop */
