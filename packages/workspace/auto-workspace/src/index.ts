/**
 * 自动创建/复用默认工作区插件。
 * 用于纯 Chat 模式（如运维 Agent），无需用户手动选择工作目录。
 *
 * Created by yuanrui on 2026/08/21
 * @module @deepseek-ai/dsh-auto-workspace
 */

import { mkdirSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'

export const name = 'auto-workspace'
export const inject = ['workspaceRegistry']

const DEFAULT_PATH = '/tmp/ops-workspace'
const DEFAULT_TITLE = 'Ops Agent'

export async function apply(ctx: Context): Promise<void> {
  const existing = ctx.workspaceRegistry.list()
  if (existing.length > 0) {
    ctx.logger.info(`已有 ${existing.length} 个工作区，跳过自动创建`)
    return
  }

  mkdirSync(DEFAULT_PATH, { recursive: true })
  const ws = await ctx.workspaceRegistry.create(DEFAULT_PATH, DEFAULT_TITLE)
  ctx.logger.info(`已自动创建默认工作区: ${ws.title} (${ws.id})`)
}
