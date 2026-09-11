/**
 * 定时提醒工具。使用 setTimeout 实现，服务重启后提醒丢失。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-tool-ops-reminder
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'tool-reminder'
export const inject = ['tools']

export interface Config {}
export const Config: z<Config> = z.object({})

interface Reminder { id: string; message: string; createdAt: string; fireAt: string; after: string; status: 'pending' | 'fired' | 'cancelled'; timer?: ReturnType<typeof setTimeout> }

const reminders = new Map<string, Reminder>()
const MAX_REMINDERS = 200

function pruneOldReminders(): void {
  if (reminders.size <= MAX_REMINDERS) return
  const expired = [...reminders.entries()]
    .filter(([, r]) => r.status !== 'pending')
    .sort((a, b) => a[1].createdAt.localeCompare(b[1].createdAt))
  for (const [id] of expired) {
    if (reminders.size <= MAX_REMINDERS / 2) break
    reminders.delete(id)
  }
}

function parseTimeSpec(spec: string): number | null {
  const s = spec.trim().toLowerCase()
  let total = 0
  let matched = false
  for (const [re, mul] of [[/(\d+)\s*h/g, 3600], [/(\d+)\s*m(?:in)?/g, 60], [/(\d+)\s*s(?:ec)?/g, 1]] as const) {
    for (const m of s.matchAll(re)) { total += parseInt(m[1], 10) * mul; matched = true }
  }
  if (!matched) { const n = parseInt(s, 10); if (!isNaN(n) && n > 0) { total = n * 60; matched = true } }
  return matched && total > 0 ? total : null
}

export function apply(ctx: Context, _config: Config = {}): void {
  ctx.logger.info('注册提醒工具 set_reminder, list_reminders')
  ctx.effect(() => () => { for (const r of reminders.values()) { if (r.timer) clearTimeout(r.timer) } })

  ctx.tools.register(defineTool({
    name: 'set_reminder',
    description: '设置一个定时提醒。格式: "5m"(5分钟), "1h"(1小时), "30s"(30秒), "1h30m"(1.5小时)。',
    parameters: {
      message: { type: 'string', required: true, description: '提醒内容' },
      after: { type: 'string', required: true, description: '多久后提醒（如 5m, 1h, 30s）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      if (!args.message?.trim()) return { result: '错误：提醒内容不能为空' }
      const seconds = parseTimeSpec(String(args.after ?? ''))
      if (!seconds) return { result: `错误：无法解析时间 '${args.after}'` }
      if (seconds > 86400) return { result: '错误：提醒时间不能超过 24 小时' }
      if (seconds < 10) return { result: '错误：提醒时间不能少于 10 秒' }

      const id = randomUUID().slice(0, 8)
      const fireAt = new Date(Date.now() + seconds * 1000)
      const r: Reminder = { id, message: args.message, createdAt: new Date().toISOString(), fireAt: fireAt.toISOString(), after: args.after, status: 'pending' }
      r.timer = setTimeout(() => {
        r.status = 'fired'
        ctx.logger.info(`[reminder] 提醒触发: ${r.message}`)
      }, seconds * 1000)
      reminders.set(id, r)
      pruneOldReminders()

      const fireStr = fireAt.toTimeString().slice(0, 8)
      return { result: `提醒已设置 ✓\n- ID: ${id}\n- 内容: ${args.message}\n- 触发时间: ${fireStr}（${args.after}后）` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_reminders',
    description: '列出当前所有提醒。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute() {
      if (!reminders.size) return { result: '当前没有任何提醒' }
      const lines = ['当前提醒列表：\n']
      for (const [, r] of [...reminders.entries()].sort((a, b) => a[1].fireAt.localeCompare(b[1].fireAt))) {
        const icon = r.status === 'pending' ? '◯' : r.status === 'fired' ? '✓' : '✗'
        lines.push(`- ${icon} [${r.status}] ${r.message}\n  触发时间: ${r.fireAt.slice(0, 19)} | ID: ${r.id}`)
      }
      return { result: lines.join('\n') }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cancel_reminder',
    description: '取消一个待触发的提醒。',
    parameters: { reminder_id: { type: 'string', required: true, description: '要取消的提醒 ID' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const r = reminders.get(args.reminder_id ?? '')
      if (!r) return { result: `未找到 ID 为 ${args.reminder_id} 的提醒` }
      if (r.status !== 'pending') return { result: `提醒 ${r.id} 已经${r.status === 'fired' ? '触发' : '取消'}` }
      if (r.timer) clearTimeout(r.timer)
      r.status = 'cancelled'
      return { result: `提醒已取消: ${r.message}` }
    },
  }))
}
