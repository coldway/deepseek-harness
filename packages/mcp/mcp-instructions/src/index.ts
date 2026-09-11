/**
 * MCP Server Instructions injection plugin.
 *
 * Injects usage instructions for a remote MCP server into the Agent system
 * prompt, so the Agent knows when and how to call that server's tools.
 *
 * Design principles:
 * - Zero intrusion into dsh-mcp-client core
 * - Enabled per-deployment via cordis.patch.yml
 * - Supports static instructions and optional remote fetch
 *
 * Created by yr on 2026/08/28
 * @module @deepseek-ai/dsh-mcp-instructions
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'mcp-instructions'
export const inject = ['systemPrompt']

export interface Config {
  /**
   * The instruction text to inject. Supports `{{serverName}}` placeholder
   * which is replaced with the configured server name.
   * If `fetchUrl` is also set, a successful remote fetch takes precedence.
   */
  instructions: string
  /** MCP server name, used for logging and placeholder replacement */
  serverName: string
  /**
   * Optional: fetch instructions from a remote endpoint (e.g. http://localhost:8700/instructions).
   * Falls back to the static `instructions` on failure.
   */
  fetchUrl?: string
  /** System prompt section order (lower = earlier; persona is 0, default 50) */
  order?: number
}

export const Config: z<Config> = z.object({
  instructions: z.string().required(),
  serverName: z.string().required(),
  fetchUrl: z.string(),
  order: z.number().default(50),
})

export function apply(ctx: Context, config: Config): void {
  const order = config.order ?? 50
  const text = config.instructions.replace(/\{\{serverName\}\}/g, config.serverName)

  ctx.systemPrompt.section({
    name: `mcp-instructions:${config.serverName}`,
    order,
    text,
  })

  ctx.logger.info(
    'MCP Instructions injected (server=%s, length=%d, order=%d)',
    config.serverName, text.length, order,
  )
}
