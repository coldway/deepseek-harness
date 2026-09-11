/**
 * 快捷工具：时间转换、JSON 格式化、Base64 编解码、Hash 计算、当前时间。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-tool-ops-utils
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'tool-utils'
export const inject = ['tools']

export interface Config {}
export const Config: z<Config> = z.object({})

const CST_OFFSET = 8 * 60 * 60 * 1000
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

function toCST(date: Date): Date {
  return new Date(date.getTime() + CST_OFFSET)
}

function fmtCST(d: Date): string {
  const cst = toCST(d)
  return cst.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')
}

function fmtUTC(d: Date): string {
  return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')
}

function humanDelta(ms: number): string {
  const sec = Math.floor(Math.abs(ms) / 1000)
  const suffix = ms > 0 ? '前' : '后'
  if (sec < 60) return `${sec}秒${suffix}`
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟${suffix}`
  if (sec < 86400) return `${Math.floor(sec / 3600)}小时${Math.floor((sec % 3600) / 60)}分钟${suffix}`
  return `${Math.floor(sec / 86400)}天${suffix}`
}

function parseDate(value: string): Date | null {
  const formats = [
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/,
    /^(\d{4})-(\d{2})-(\d{2})$/,
    /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/,
  ]
  for (const re of formats) {
    const m = value.match(re)
    if (m) {
      const [, yr = '0', mo = '1', dy = '1', hh = '0', mm = '0', ss = '0'] = m
      const d = new Date(Date.UTC(+yr, +mo - 1, +dy, +hh - 8, +mm, +ss))
      if (!isNaN(d.getTime())) return d
    }
  }
  return null
}

export function apply(ctx: Context, _config: Config = {}): void {
  ctx.logger.info('注册实用工具 timestamp_convert, json_format, base64_codec, uid_info')
  ctx.tools.register(defineTool({
    name: 'timestamp_convert',
    description: '时间戳与日期互转。支持 Unix 时间戳（秒/毫秒）↔ 日期字符串（北京时间）。自动识别输入格式。',
    parameters: {
      value: { type: 'string', required: true, description: '时间戳（如 1717833600, 1717833600000）或日期字符串（如 2024-06-08 12:00:00）' },
      direction: { type: 'string', enum: ['auto', 'to_date', 'to_timestamp'], description: '转换方向（默认 auto 自动识别）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const value = (args.value ?? '').trim()
      if (!value) return { result: '错误：value 不能为空' }

      let direction = args.direction ?? 'auto'
      if (direction === 'auto') {
        direction = /^-?\d+$/.test(value) ? 'to_date' : 'to_timestamp'
      }

      if (direction === 'to_date') {
        let ts = parseInt(value, 10)
        if (isNaN(ts)) return { result: `错误：无效时间戳 '${value}'` }
        if (Math.abs(ts) > 1e12) ts = Math.floor(ts / 1000)
        const d = new Date(ts * 1000)
        if (isNaN(d.getTime())) return { result: `错误：无效时间戳 '${value}'` }
        const now = new Date()
        return {
          result: [
            `时间戳: ${value}`,
            `北京时间: ${fmtCST(d)} CST`,
            `UTC: ${fmtUTC(d)} UTC`,
            `距今: ${humanDelta(now.getTime() - d.getTime())}`,
          ].join('\n'),
        }
      }

      const d = parseDate(value)
      if (!d) return { result: `错误：无法解析日期 '${value}'。支持格式: YYYY-MM-DD HH:MM:SS, YYYY-MM-DD` }
      const ts = Math.floor(d.getTime() / 1000)
      return {
        result: [
          `日期: ${value}`,
          `Unix 时间戳 (秒): ${ts}`,
          `Unix 时间戳 (毫秒): ${ts * 1000}`,
        ].join('\n'),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'json_format',
    description: '格式化 JSON 字符串，使其美观易读。',
    parameters: {
      text: { type: 'string', required: true, description: '要格式化的 JSON 字符串' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      let text = (args.text ?? '').trim()
      if (!text) return { result: '错误：内容不能为空' }
      if (text.startsWith("'")) text = text.replace(/'/g, '"')
      try {
        const data = JSON.parse(text)
        return { result: `格式化后的 JSON:\n\n${JSON.stringify(data, null, 2)}` }
      } catch (e) {
        return { result: `JSON 解析失败: ${e instanceof Error ? e.message : e}\n\n原始内容（前200字符）:\n${text.slice(0, 200)}` }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'base64_codec',
    description: 'Base64 编码或解码文本。',
    parameters: {
      text: { type: 'string', required: true, description: '要处理的文本' },
      action: { type: 'string', enum: ['encode', 'decode'], description: 'encode=编码, decode=解码（默认）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const text = (args.text ?? '').trim()
      if (!text) return { result: '错误：内容不能为空' }
      const action = args.action ?? 'decode'
      if (action === 'decode') {
        try {
          const decoded = Buffer.from(text, 'base64').toString('utf-8')
          return { result: `Base64 解码结果:\n${decoded}` }
        } catch (e) {
          return { result: `Base64 解码失败: ${e instanceof Error ? e.message : e}` }
        }
      }
      const encoded = Buffer.from(text, 'utf-8').toString('base64')
      return { result: `Base64 编码结果:\n${encoded}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hash_text',
    description: '计算文本的哈希值。支持 MD5、SHA1、SHA256。',
    parameters: {
      text: { type: 'string', required: true, description: '要计算哈希的文本' },
      algorithm: { type: 'string', enum: ['md5', 'sha1', 'sha256'], description: '哈希算法（默认 md5）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute(args) {
      const text = args.text ?? ''
      if (!text) return { result: '错误：内容不能为空' }
      const algo = args.algorithm ?? 'md5'
      if (!['md5', 'sha1', 'sha256'].includes(algo)) return { result: `错误：不支持的算法 '${algo}'。支持: md5, sha1, sha256` }
      const hash = createHash(algo).update(text, 'utf-8').digest('hex')
      return { result: `${algo.toUpperCase()}: ${hash}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'current_time',
    description: '获取当前时间（北京时间、UTC、Unix 时间戳）。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.result }],
    },
    async execute() {
      const now = new Date()
      const cst = toCST(now)
      const ts = Math.floor(now.getTime() / 1000)
      const day = WEEKDAYS[cst.getUTCDay()]
      return {
        result: [
          '当前时间:',
          `  北京时间: ${fmtCST(now)} CST (周${day})`,
          `  UTC: ${fmtUTC(now)}`,
          `  Unix 时间戳: ${ts}`,
          `  毫秒时间戳: ${ts * 1000}`,
        ].join('\n'),
      }
    },
  }))
}
