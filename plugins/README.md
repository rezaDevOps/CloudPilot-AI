# Plugins — Business Capabilities

Each subdirectory is a self-contained business capability owning its `domain`,
`application`, `infrastructure`, `agent`, `prompts`, `operations`, `events` and `ui`.

## Rules (enforced by CI, not convention)

A plugin **may** depend on `@cloudpilot/kernel`, `@cloudpilot/agent`, `@cloudpilot/cloud`,
`@cloudpilot/shared`, `@cloudpilot/types` and `zod`. Nothing else may appear in its
`dependencies`.

`@cloudpilot/cloud` is permitted because it holds _provider-neutral_ contracts and no
vendor code — depending on it is what lets one plugin run against AWS, Azure or GCP.
Depending on `@cloudpilot/aws` remains forbidden.

A plugin **must never**:

- import another plugin — communicate through domain events with consumer-declared schemas
- import `@cloudpilot/aws` or any `@aws-sdk/*` package
- import `react`, `next`, `express`, `graphql` or any framework
- import `@cloudpilot/transport` or `@cloudpilot/ui`
- contain prompt text in a `.ts` file — prompts are versioned Markdown under `prompts/`

Violations fail the build via `.dependency-cruiser.cjs` and
`@cloudpilot/eslint-config/plugin`.

See [docs/architecture/plugins.md](../docs/architecture/plugins.md).

## Planned

| Plugin    | Milestone | Status                                                      |
| --------- | --------- | ----------------------------------------------------------- |
| `example` | 2         | Not started — permanent CI fixture proving plugin isolation |
| `finops`  | 6         | Not started                                                 |

Incident, Security, Reliability and Compliance agents are explicitly out of MVP scope.
Adding one must require only a new directory here plus one line in
`cloudpilot.plugins.json`.
