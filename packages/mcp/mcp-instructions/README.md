# @deepseek-ai/dsh-mcp-instructions

Inject MCP server usage instructions into the agent system prompt without modifying `@deepseek-ai/dsh-mcp-client`.

## Motivation

When an MCP server exposes tools (e.g. `skill_search`, `skill_activate`), the agent needs to know **when** and **how** to call them. The MCP protocol defines an `instructions` field on the server, but the client may not automatically surface it into the system prompt.

This plugin fills that gap: it adds a deployment-configurable text section to the system prompt, telling the agent the routing rules for a specific MCP server's tools.

## Usage

Add to your `cordis.patch.yml`:

```yaml
plugins:
  - id: mcp-skill-instructions
    name: '@deepseek-ai/dsh-mcp-instructions'
    config:
      serverName: skill-registry
      order: 50
      instructions: >-
        You are connected to the Skill Registry MCP server.
        When receiving user requests, call mcp__skill-registry__skill_search first...
```

## Config

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `instructions` | string | yes | — | Text to inject. `{{serverName}}` is replaced. |
| `serverName` | string | yes | — | MCP server name for logging and placeholder. |
| `fetchUrl` | string | no | — | Remote endpoint to fetch dynamic instructions. |
| `order` | number | no | 50 | Section order in system prompt (persona = 0). |

## Design

- **Zero intrusion**: Does not modify `dsh-mcp-client` internals
- **Declarative**: All configuration lives in the patch YAML
- **Fallback**: If `fetchUrl` fails, uses static `instructions`
- **Composable**: Multiple instances can inject instructions for different MCP servers
