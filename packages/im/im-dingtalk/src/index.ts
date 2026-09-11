/**
 * 钉钉 Stream 模式机器人集成。
 * 接收钉钉消息 → 路由到 DSH agent loop → 回复钉钉。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-im-dingtalk
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'

export const name = 'im-dingtalk'

// ─── 对外发送服务（供 im-notify 等插件复用） ──────────────────

export interface DingtalkSendService {
  /** 发送消息给指定用户（userId），text 为 Markdown 或纯文本 */
  sendToUser(userId: string, text: string, opts?: { markdown?: boolean }): Promise<string>
  /** 发送消息到群聊（openConversationId） */
  sendToGroup(openConversationId: string, text: string, opts?: { markdown?: boolean }): Promise<string>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    imDingtalk: DingtalkSendService
  }
}

export interface Config {
  enabled?: boolean
  clientId?: string
  clientSecret?: string
  adminUserId?: string
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  clientId: z.string().default(''),
  clientSecret: z.string().default(''),
  adminUserId: z.string().default(''),
})

const DEDUP_MAX = 2000
const MD_RE = /[#*`\-|>]|\n\n|\d+\.\s/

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

class TokenCache {
  private token = ''
  private expiresAt = 0

  constructor(private clientId: string, private clientSecret: string) {}

  async get(): Promise<string> {
    if (this.token && Date.now() / 1000 < this.expiresAt - 60) return this.token
    try {
      const resp = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: this.clientId, appSecret: this.clientSecret }),
        signal: AbortSignal.timeout(5000),
      })
      const data = await resp.json() as { accessToken?: string; expireIn?: number }
      this.token = data.accessToken ?? ''
      this.expiresAt = Date.now() / 1000 + (data.expireIn ?? 7200)
      return this.token
    } catch {
      return ''
    }
  }
}

interface ChatbotMessage {
  messageId?: string
  senderId?: string
  senderNick?: string
  conversationId?: string
  conversationType?: string
  text?: { content?: string }
  robotCode?: string
}

async function replyText(
  token: string,
  robotCode: string,
  message: ChatbotMessage,
  text: string,
  isMarkdown = false,
): Promise<string> {
  if (!token) return ''
  const headers: Record<string, string> = {
    'x-acs-dingtalk-access-token': token,
    'Content-Type': 'application/json',
  }
  const isGroup = message.conversationType === '2'

  try {
    if (isGroup) {
      const body = isMarkdown
        ? {
          robotCode,
          openConversationId: message.conversationId,
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({
            title: text.split('\n', 1)[0].slice(0, 20).replace(/[#* ]/g, '') || 'Ops Agent',
            text,
          }),
        }
        : {
          robotCode,
          openConversationId: message.conversationId,
          msgKey: 'sampleText',
          msgParam: JSON.stringify({ content: text }),
        }
      const resp = await fetch('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      const result = await resp.json() as { processQueryKey?: string }
      return result.processQueryKey ?? ''
    } else {
      const body = isMarkdown
        ? {
          robotCode,
          userIds: [message.senderId],
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({
            title: text.split('\n', 1)[0].slice(0, 20).replace(/[#* ]/g, '') || 'Ops Agent',
            text,
          }),
        }
        : {
          robotCode,
          userIds: [message.senderId],
          msgKey: 'sampleText',
          msgParam: JSON.stringify({ content: text }),
        }
      const resp = await fetch('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      const result = await resp.json() as { processQueryKey?: string }
      return result.processQueryKey ?? ''
    }
  } catch {
    return ''
  }
}

async function recallMessage(
  token: string,
  robotCode: string,
  processQueryKey: string,
  isGroup: boolean,
  conversationId: string,
): Promise<void> {
  if (!token || !processQueryKey) return
  const headers: Record<string, string> = {
    'x-acs-dingtalk-access-token': token,
    'Content-Type': 'application/json',
  }
  try {
    if (isGroup) {
      await fetch('https://api.dingtalk.com/v1.0/robot/groupMessages/recall', {
        method: 'POST', headers,
        body: JSON.stringify({ robotCode, processQueryKey, openConversationId: conversationId }),
        signal: AbortSignal.timeout(5000),
      })
    } else {
      await fetch('https://api.dingtalk.com/v1.0/robot/oToMessages/batchRecall', {
        method: 'POST', headers,
        body: JSON.stringify({ robotCode, processQueryKeys: [processQueryKey] }),
        signal: AbortSignal.timeout(5000),
      })
    }
  } catch { /* 撤回失败不影响主流程 */ }
}

export async function apply(ctx: Context, config: Config = {}): Promise<(() => void) | undefined> {
  if (!config.enabled) {
    ctx.logger.info('钉钉集成已禁用（enabled=false）')
    return
  }

  if (!config.clientId || !config.clientSecret) {
    ctx.logger.warn('缺少 clientId/clientSecret，无法启动')
    return
  }

  const tokenCache = new TokenCache(config.clientId, config.clientSecret)
  const dedup = new LRUDedup()
  const robotCode = config.clientId

  // ─── 提供发送服务（HTTP API 发送，不依赖 Stream 连接） ──────────
  ctx.provide('imDingtalk', {
    async sendToUser(userId: string, text: string, opts?: { markdown?: boolean }): Promise<string> {
      if (!userId) return ''
      const token = await tokenCache.get()
      return replyText(token, robotCode, { senderId: userId, conversationType: '1' }, text, opts?.markdown ?? true)
    },
    async sendToGroup(openConversationId: string, text: string, opts?: { markdown?: boolean }): Promise<string> {
      if (!openConversationId) return ''
      const token = await tokenCache.get()
      return replyText(token, robotCode, { conversationId: openConversationId, conversationType: '2' }, text, opts?.markdown ?? true)
    },
  })
  ctx.logger.info('imDingtalk 发送服务已提供（robotCode=%s）', robotCode)

  // 通过 ctx.inject 回调捕获 agents / agentDefaultModel 服务引用
  // 插件不阻塞启动，DingTalk 连接立即建立，收到消息时检查服务是否就绪
  let agentsRef: Context['agents'] | undefined
  let defaultModelRef: Context['agentDefaultModel'] | undefined
  ctx.inject(['agents', 'agentDefaultModel'], (scope) => {
    agentsRef = scope.agents
    defaultModelRef = scope.agentDefaultModel
    ctx.logger.info('agents & agentDefaultModel 服务已就绪')
    return () => {
      agentsRef = undefined
      defaultModelRef = undefined
    }
  })

  async function handleMessage(incoming: ChatbotMessage): Promise<void> {
    const msgId = incoming.messageId ?? ''
    const senderId = incoming.senderId ?? ''
    const senderNick = incoming.senderNick ?? ''
    const conversationId = incoming.conversationId ?? ''
    const conversationType = incoming.conversationType ?? '1'
    const isGroup = conversationType === '2'

    if (msgId && dedup.seen(msgId)) return
    if (msgId) dedup.add(msgId)

    const text = (incoming.text?.content ?? '').trim()
    if (!text) return

    const channelId = isGroup
      ? `dingtalk_group_${conversationId}`
      : `dingtalk_dm_${createHash('md5').update(senderId).digest('hex').slice(0, 16)}`

    if (text.startsWith('/')) {
      const token = await tokenCache.get()
      const reply = await handleCommand(text, channelId)
      await replyText(token, robotCode, incoming, reply)
      return
    }

    ctx.logger.info('收到消息: channel=%s, user=%s(%s), text=%s', channelId, senderNick, senderId, text.slice(0, 100))

    const token = await tokenCache.get()
    const pendingKey = await replyText(token, robotCode, incoming, '正在处理中...')

    try {
      const reply = await routeToAgent(channelId, text, {
        senderId, senderNick, conversationId, conversationType,
      })

      if (pendingKey) await recallMessage(token, robotCode, pendingKey, isGroup, conversationId)

      const useMarkdown = reply.length > 100 || MD_RE.test(reply)
      await replyText(token, robotCode, incoming, reply, useMarkdown)
      ctx.logger.info('回复已发送: channel=%s, len=%d, markdown=%s', channelId, reply.length, useMarkdown)
    } catch (e) {
      ctx.logger.error('消息处理失败: %s', e)
      if (pendingKey) await recallMessage(token, robotCode, pendingKey, isGroup, conversationId)
      await replyText(token, robotCode, incoming, `处理失败：${e}`)
    }
  }

  async function handleCommand(text: string, channelId: string): Promise<string> {
    const cmd = text.trim().toLowerCase()
    if (cmd === '/help') return '可用命令：\n/reset - 重置当前会话\n/status - 查看状态\n/help - 帮助'
    if (cmd === '/status') return `Ops Agent (DSH) 运行中\n活跃会话: ${channelAgents.size}`
    if (cmd === '/reset') {
      const handle = channelAgents.get(channelId)
      if (handle) {
        channelAgents.delete(channelId)
        await handle.dispose().catch(() => {})
      }
      return '会话已重置，下次发消息将开启新对话。'
    }
    return `未知命令: ${cmd}\n输入 /help 查看可用命令`
  }

  const channelAgents = new Map<string, AgentHandle>()

  function extractAssistantText(events: readonly SessionEvent[], fromSeq: number): string {
    let text = ''
    for (const event of events) {
      if (event.seq < fromSeq) continue
      if (event.type === 'assistant/message') {
        const joined = (event as SessionEvent<'assistant/message'>).data.message.content
          .filter((block: unknown) => (block as Record<string, unknown>).type === 'text')
          .map((block: unknown) => (block as Record<string, unknown>).text)
          .join('')
        if (joined) text = joined
      }
    }
    return text
  }

  async function getOrCreateAgent(channelId: string): Promise<Agent | undefined> {
    const existing = channelAgents.get(channelId)
    if (existing) return existing.agent

    if (!agentsRef || !defaultModelRef) {
      ctx.logger.warn('Agent 服务未就绪 (agents=%s, defaultModel=%s)', !!agentsRef, !!defaultModelRef)
      return undefined
    }

    const stableId = SessionId(`dingtalk-${channelId}`)
    const selection = defaultModelRef.currentSelection()
    const workspaceCwd = '/tmp/ops-workspace'

    const liveAgent = agentsRef.get(stableId)
    if (liveAgent) {
      ctx.logger.info('channel=%s 复用注册表中的 Agent', channelId)
      return liveAgent
    }

    const setupFn = (agentCtx: Context) => {
      const selected: ModelSelectionRef = { current: selection, assembled: undefined }
      installModelSelection(agentCtx, selected)
    }

    // 优先 resume（进程重启后会话仍在持久化存储中），失败则 create
    try {
      const handle = await agentsRef.resume({
        resumeSessionId: stableId,
        agentOptions: { provider: selection.provider, model: selection.model },
        setup: setupFn,
      })
      channelAgents.set(channelId, handle)
      ctx.logger.info('channel=%s resume 成功 (seq=%d)', channelId, handle.agent.session.seq)
      return handle.agent
    } catch {
      ctx.logger.info('channel=%s resume 失败, 尝试 create', channelId)
    }

    try {
      const handle = await agentsRef.create({
        sessionId: stableId,
        meta: { cwd: workspaceCwd },
        agentOptions: { provider: selection.provider, model: selection.model },
        setup: setupFn,
      })
      channelAgents.set(channelId, handle)
      ctx.logger.info('channel=%s create 成功 (seq=%d)', channelId, handle.agent.session.seq)
      return handle.agent
    } catch (e) {
      ctx.logger.error('channel=%s create 也失败: %s', channelId, e)
      return undefined
    }
  }

  async function routeToAgent(
    channelId: string,
    text: string,
    _metadata: Record<string, string>,
  ): Promise<string> {
    const agent = await getOrCreateAgent(channelId)
    if (!agent) {
      return 'Agent Loop 未就绪，无法处理消息。'
    }

    await agent.whenIdle()
    const firstSeq = agent.session.seq

    ctx.logger.info('channel=%s 发送消息到 Agent (seq=%d)', channelId, firstSeq)
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))

    await agent.whenIdle()

    const reply = extractAssistantText(agent.session.events, firstSeq)
    ctx.logger.info('channel=%s Agent 回复 (seq %d->%d, reply_len=%d)', channelId, firstSeq, agent.session.seq, reply.length)
    return reply || '(Agent 未产生文本回复)'
  }

  let DingTalk: typeof import('dingtalk-stream')
  try {
    const mod = await import('dingtalk-stream')
    DingTalk = (mod as Record<string, unknown>).default ?? mod
  } catch (e) {
    ctx.logger.error('无法导入 dingtalk-stream: %s', e)
    return
  }

  const client = new DingTalk.DWClient({
    clientId: config.clientId ?? '',
    clientSecret: config.clientSecret ?? '',
  })

  client.registerCallbackListener(DingTalk.TOPIC_ROBOT, async (message: unknown) => {
    try {
      const msg = message as { data?: string; headers?: Record<string, string> }
      const data = msg.data ? JSON.parse(msg.data) : {}
      const chatbotMsg: ChatbotMessage = {
        messageId: data.msgId ?? data.messageId ?? '',
        senderId: data.senderStaffId ?? data.senderId ?? '',
        senderNick: data.senderNick ?? '',
        conversationId: data.conversationId ?? '',
        conversationType: data.conversationType ?? '1',
        text: { content: data.text?.content ?? '' },
        robotCode: data.robotCode ?? '',
      }
      await handleMessage(chatbotMsg)
    } catch (e) {
      ctx.logger.error('消息回调异常: %s', e)
    }
    return DingTalk.EventAck.SUCCESS
  })

  try {
    await client.connect()
    ctx.logger.info('Stream 连接已建立 (clientId=%s)', config.clientId)
  } catch (e) {
    ctx.logger.error('Stream 连接失败: %s', e)
    return
  }

  return () => {
    ctx.logger.info('正在断开 Stream 连接...')
    client.disconnect()
    for (const [channelId, handle] of channelAgents) {
      ctx.logger.info('清理 channel=%s 的 Agent', channelId)
      void handle.dispose().catch(() => {})
    }
    channelAgents.clear()
  }
}
