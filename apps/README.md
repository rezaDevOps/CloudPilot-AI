# Apps — Composition Roots

The only tier permitted to see the whole system. Each app binds ports to concrete
adapters, loads plugins from the manifest, and mounts transports.

Application logic does **not** live here. An app should be thin enough to read in one
sitting: wiring, and nothing else.

## Planned

| App          | Milestone | Purpose                                                                                                                                                              |
| ------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli`        | 6         | Console entrypoint — `pnpm report:weekly`. Smoke-tests the vertical slice before any UI exists.                                                                      |
| `mcp-server` | 6         | Standalone MCP server process. The **sole holder of AWS credentials**, which is what makes the MCP boundary a real process boundary rather than a naming convention. |
| `web`        | 8         | Next.js App Router — Dashboard, Reports, Chat, Settings.                                                                                                             |

See [docs/architecture/README.md](../docs/architecture/README.md).
