/**
 * 通知推送 HTTP API 插件。
 * 暴露 POST /api/internal/notify，供本地服务（cookie-keeper 等）推送 IM 通知。
 * 发送能力复用 im-dingtalk 提供的 imDingtalk 服务。
 *
 * Created by ops-agent on 2026/09/03
 * @module @deepseek-ai/dsh-im-notify
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'im-notify'

export interface Config {
  enabled?: boolean
  host?: string
  port?: number
  /** user_id 未指定时的默认接收人（钉钉 userId） */
  adminUserId?: string
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  host: z.string().default('127.0.0.1'),
  port: z.number().default(9094),
  adminUserId: z.string().default(''),
})

interface NotifyBody {
  title?: string
  content?: string
  user_id?: string
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function json(resp: ServerResponse, status: number, data: Record<string, unknown>): void {
  resp.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  resp.end(JSON.stringify(data))
}

export async function apply(ctx: Context, config: Config = {}): Promise<(() => void) | undefined> {
  if (!config.enabled) {
    ctx.logger.info('通知推送 API 已禁用（enabled=false）')
    return
  }

  // 等待 im-dingtalk 的发送服务就绪（插件加载顺序无关）
  let send: Context['imDingtalk'] | undefined
  ctx.inject(['imDingtalk'], (scope) => {
    send = scope.imDingtalk
    ctx.logger.info('imDingtalk 发送服务已就绪')
    return () => {
      send = undefined
    }
  })

  const server = createServer(async (req, res) => {
    const url = (req.url ?? '').split('?')[0]

    if (req.method === 'GET' && (url === '/api/internal/health' || url === '/health')) {
      return json(res, 200, { status: 'ok', service: 'im-notify' })
    }

    if (req.method === 'POST' && (url === '/api/internal/notify' || url === '/api/notify')) {
      if (!send) {
        ctx.logger.warn('通知请求被拒绝：imDingtalk 服务未就绪')
        return json(res, 503, { status: 'error', message: 'imDingtalk 服务未就绪' })
      }
      try {
        const body = JSON.parse(await readBody(req)) as NotifyBody
        const title = body.title || '通知'
        const content = body.content || ''
        const userId = body.user_id || config.adminUserId || ''
        if (!content) {
          return json(res, 400, { status: 'error', message: 'content 不能为空' })
        }
        const text = `## ${title}\n\n${content}`
        const processQueryKey = await send.sendToUser(userId, text, { markdown: true })
        if (!processQueryKey) {
          ctx.logger.error('通知发送失败: title=%s, user=%s', title, userId)
          return json(res, 502, { status: 'error', message: '钉钉发送失败' })
        }
        ctx.logger.info('通知已推送: title=%s, user=%s', title, userId)
        return json(res, 200, { status: 'success', processQueryKey })
      } catch (e) {
        ctx.logger.error('通知处理异常: %s', e)
        return json(res, 500, { status: 'error', message: String(e) })
      }
    }

    return json(res, 404, { status: 'error', message: 'not found' })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })
  ctx.logger.info('通知推送 API 已启动: http://%s:%d/api/internal/notify', config.host, config.port)

  return () => {
    ctx.logger.info('正在关闭通知推送 API...')
    server.close()
  }
}
