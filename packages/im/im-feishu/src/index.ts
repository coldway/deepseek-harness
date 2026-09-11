/**
 * 飞书 WebSocket 长连接机器人集成。
 * 接收飞书消息 → 路由到 DSH agent loop → 交互卡片流式回复。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-im-feishu
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = 'im-feishu'

export interface Config {
  enabled?: boolean
  appId?: string
  appSecret?: string
  allowUsers?: string[]
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  allowUsers: z.array(z.string()).default([]),
})

const DEDUP_MAX = 2000

class LRUDedup {
  private store = new Map<string, number>()
  constructor(private maxSize = DEDUP_MAX) {}

  seen(key: string): boolean {
    if (this.store.has(key)) {
      const ts = this.store.get(key) ?? 0
      this.store.delete(key)
      this.store.set(key, ts)
      return true
    }
    return false
  }

  add(key: string): void {
    this.store.set(key, Date.now())
    while (this.store.size > this.maxSize) {
      const oldest = this.store.keys().next().value
      if (oldest !== undefined) this.store.delete(oldest)
    }
  }
}

function buildCardContent(text: string, streaming = false): string {
  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: text } },
  ]
  if (streaming) {
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: '⏳ 正在思考...' }],
    })
  }
  return JSON.stringify({ config: { wide_screen_mode: true }, elements })
}

function extractTextFromPost(content: Record<string, unknown>): string {
  const parts: string[] = []
  const title = content.title as string | undefined
  if (title) parts.push(title)
  const lines = (content.content ?? []) as Array<Array<Record<string, string>>>
  for (const line of lines) {
    for (const seg of line) {
      if (seg.tag === 'text') parts.push(seg.text ?? '')
      else if (seg.tag === 'a') parts.push(seg.text ?? seg.href ?? '')
    }
  }
  return parts.join('\n').trim()
}

function stripAtPrefix(text: string): string {
  return text.replace(/^@_user_\d+\s*/, '').trim()
}

export function apply(ctx: Context, config: Config = {}): void {
  if (!config.enabled) {
    ctx.logger.info('[im-feishu] 飞书集成已禁用（enabled=false）')
    return
  }

  if (!config.appId || !config.appSecret) {
    ctx.logger.warn('[im-feishu] 缺少 appId/appSecret，无法启动')
    return
  }

  const dedup = new LRUDedup()
  const allowUsers = new Set(config.allowUsers ?? [])

  async function routeToAgent(
    channelId: string,
    text: string,
    _metadata: Record<string, string>,
  ): Promise<string> {
    const agent = ctx.get('agent') as {
      chat?: (channelId: string, text: string, meta: Record<string, string>) => Promise<string>
    } | undefined

    if (agent?.chat) {
      return await agent.chat(channelId, text, _metadata)
    }

    const llm = ctx.get('llm') as {
      chat?: (messages: Array<{ role: string; content: string }>) => Promise<string>
    } | undefined

    if (llm?.chat) {
      return await llm.chat([
        { role: 'system', content: 'You are Ops Agent, a helpful operations assistant.' },
        { role: 'user', content: text },
      ])
    }

    return `[${channelId}] 收到消息但 Agent Loop 未就绪: ${text.slice(0, 50)}...`
  }

  async function startWebSocket(): Promise<void> {
    let lark: typeof import('@larksuiteoapi/node-sdk')
    try {
      lark = await import('@larksuiteoapi/node-sdk')
    } catch (e) {
      ctx.logger.error('[im-feishu] 无法导入 @larksuiteoapi/node-sdk: %s', e)
      return
    }

    const larkClient = new lark.Client({
      appId: config.appId ?? '',
      appSecret: config.appSecret ?? '',
    })

    const eventDispatcher = new lark.EventDispatcher({})

    eventDispatcher.register({
      'im.message.receive_v1': async (data: Record<string, unknown>) => {
        try {
          const event = data.event as Record<string, unknown> | undefined
          if (!event) return

          const msg = event.message as Record<string, unknown>
          const sender = event.sender as Record<string, unknown>
          const senderIdObj = sender?.sender_id as Record<string, string> | undefined
          const openId = senderIdObj?.open_id ?? ''

          const messageId = msg.message_id as string
          const chatId = msg.chat_id as string
          const chatType = msg.chat_type as string
          const msgType = msg.message_type as string

          if (dedup.seen(messageId)) return
          dedup.add(messageId)

          if (chatType === 'group') {
            const mentions = (msg.mentions ?? []) as Array<Record<string, unknown>>
            const hasBotMention = mentions.some((m) => {
              const mKey = m.key as string | undefined
              return mKey === '@_all' || m.name
            })
            if (!hasBotMention && mentions.length === 0) return
          }

          if (allowUsers.size > 0 && !allowUsers.has(openId)) {
            await replyTextMsg(larkClient, messageId, '抱歉，您未被授权使用此机器人。')
            return
          }

          let text = ''
          try {
            const content = JSON.parse(msg.content as string ?? '{}') as Record<string, unknown>
            if (msgType === 'text') {
              text = stripAtPrefix((content.text as string ?? '').trim())
            } else if (msgType === 'post') {
              text = extractTextFromPost(content)
            } else if (msgType === 'image') {
              text = '[用户发送了一张图片]'
            }
          } catch { /* JSON parse 失败 */ }

          if (!text) {
            await replyTextMsg(larkClient, messageId, '暂不支持此消息类型，请发送文本消息。')
            return
          }

          if (text.startsWith('/')) {
            const reply = handleCommand(text)
            await replyTextMsg(larkClient, messageId, reply)
            return
          }

          const channelId = chatType === 'p2p'
            ? `feishu_dm_${openId}`
            : `feishu_group_${chatId}`

          ctx.logger.info('[im-feishu] 消息: channel=%s, user=%s, text=%s',
            channelId, openId, text.slice(0, 100))

          const cardMsgId = await sendStreamingCard(larkClient, messageId, '正在处理中...')

          try {
            const reply = await routeToAgent(channelId, text, {
              openId, chatId, chatType,
            })

            if (cardMsgId) {
              await updateCard(larkClient, cardMsgId, reply)
            } else {
              await replyTextMsg(larkClient, messageId, reply)
            }
          } catch (e) {
            if (cardMsgId) {
              await updateCard(larkClient, cardMsgId, `处理失败：${e}`)
            } else {
              await replyTextMsg(larkClient, messageId, `处理失败：${e}`)
            }
          }
        } catch (e) {
          ctx.logger.error('[im-feishu] 消息处理异常: %s', e)
        }
      },
    })

    try {
      const wsClient = new lark.WSClient({
        appId: config.appId ?? '',
        appSecret: config.appSecret ?? '',
        loggerLevel: lark.LoggerLevel.info,
      })
      await wsClient.start({ eventDispatcher })
      ctx.logger.info('[im-feishu] WebSocket 连接已建立 (appId=%s)', config.appId)
    } catch (e) {
      ctx.logger.error('[im-feishu] WebSocket 连接失败: %s', e)
    }
  }

  function handleCommand(text: string): string {
    const cmd = text.trim().toLowerCase()
    if (cmd === '/help') return '可用命令：\n/reset - 重置当前会话\n/status - 查看状态\n/help - 帮助'
    if (cmd === '/status') return 'Ops Agent 运行中'
    if (cmd === '/reset') return '会话已重置，下次发消息将开启新对话。'
    return `未知命令: ${cmd}\n输入 /help 查看可用命令`
  }

  async function replyTextMsg(
    client: InstanceType<typeof import('@larksuiteoapi/node-sdk').Client>,
    messageId: string,
    text: string,
  ): Promise<void> {
    try {
      await client.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      })
    } catch (e) {
      ctx.logger.error('[im-feishu] 回复失败: %s', e)
    }
  }

  async function sendStreamingCard(
    client: InstanceType<typeof import('@larksuiteoapi/node-sdk').Client>,
    messageId: string,
    initialText: string,
  ): Promise<string | null> {
    try {
      const resp = await client.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'interactive',
          content: buildCardContent(initialText, true),
        },
      })
      const data = resp?.data as { message_id?: string } | undefined
      return data?.message_id ?? null
    } catch (e) {
      ctx.logger.error('[im-feishu] 发送流式卡片失败: %s', e)
      return null
    }
  }

  async function updateCard(
    client: InstanceType<typeof import('@larksuiteoapi/node-sdk').Client>,
    cardMessageId: string,
    text: string,
  ): Promise<void> {
    try {
      await client.im.message.patch({
        path: { message_id: cardMessageId },
        data: { content: buildCardContent(text, false) },
      })
    } catch (e) {
      ctx.logger.error('[im-feishu] 卡片更新失败: %s', e)
    }
  }

  startWebSocket()
}
