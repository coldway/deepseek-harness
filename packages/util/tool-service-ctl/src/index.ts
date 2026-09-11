/**
 * 本地服务管理工具。
 * 通过 lmgr CLI 启动/停止/重启本地托管服务，查看服务日志。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-tool-ops-service-ctl
 */

import { execFile } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'tool-service-ctl'
export const inject = ['tools']

export interface Config {
  lmgrPath?: string
  cmdTimeout?: number
}

export const Config: z<Config> = z.object({
  lmgrPath: z.string().default('/Users/yuanrui/go/src/gitlab.p1staff.com/new/AI-Coding/workspace/AI-agent/launchctl-manager/lmgr'),
  cmdTimeout: z.number().default(30),
})

const ANSI_RE = /\x1b\[[0-9;]*m/g
const SERVICE_NAME_RE = /^[a-zA-Z0-9_-]+$/

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

function runLmgr(lmgrPath: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(lmgrPath, args, { timeout: timeout * 1000 }, (err, stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') { resolve(`lmgr 不存在: ${lmgrPath}`); return }
        if (err.killed) { resolve(`命令超时（${timeout}s）`); return }
      }
      let output = stripAnsi((stdout ?? '').trim())
      if (stderr?.trim()) {
        const cleanErr = stripAnsi(stderr.trim())
        if (cleanErr) output += `\n[错误] ${cleanErr}`
      }
      resolve(output || '(无输出)')
    })
  })
}

function validateServiceName(name: string): string | null {
  if (!name || !name.trim()) return '错误：服务名不能为空'
  if (!SERVICE_NAME_RE.test(name.trim())) return '错误：服务名包含非法字符'
  return null
}

export function apply(ctx: Context, config: Config = {}): void {
  const lmgr = config.lmgrPath ?? '/Users/yuanrui/go/src/gitlab.p1staff.com/new/AI-Coding/workspace/AI-agent/launchctl-manager/lmgr'
  const timeout = config.cmdTimeout ?? 30

  ctx.logger.info('注册服务控制工具 list_services, restart_service (lmgr=%s)', lmgr)
  ctx.tools.register(defineTool({
    name: 'list_services',
    description: '列出所有本地托管服务的运行状态、端口、健康检查结果。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute() {
      return { result: await runLmgr(lmgr, ['ls'], timeout) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'start_service',
    description: '启动指定的本地服务（未运行时使用）。',
    parameters: {
      service_name: { type: 'string', required: true, description: '服务名（如 hn-reader, harness, model-proxy 等）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const err = validateServiceName(args.service_name)
      if (err) return { result: err }
      return { result: await runLmgr(lmgr, ['start', args.service_name.trim()], timeout) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'stop_service',
    description: '停止指定的本地服务。',
    parameters: {
      service_name: { type: 'string', required: true, description: '服务名' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const err = validateServiceName(args.service_name)
      if (err) return { result: err }
      return { result: await runLmgr(lmgr, ['stop', args.service_name.trim()], timeout) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'restart_service',
    description: '重启指定的本地服务。可用服务名通过 list_services 查看。',
    parameters: {
      service_name: { type: 'string', required: true, description: '服务名' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const err = validateServiceName(args.service_name)
      if (err) return { result: err }
      return { result: await runLmgr(lmgr, ['restart', args.service_name.trim()], timeout) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'service_logs',
    description: '查看指定服务的最近日志输出。',
    parameters: {
      service_name: { type: 'string', required: true, description: '服务名' },
      lines: { type: 'number', description: '查看最近多少行日志（默认50，最大200）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const err = validateServiceName(args.service_name)
      if (err) return { result: err }
      const lines = Math.min(Math.max(args.lines ?? 50, 10), 200)
      return { result: await runLmgr(lmgr, ['logs', args.service_name.trim(), '-n', String(lines)], timeout) }
    },
  }))
}
