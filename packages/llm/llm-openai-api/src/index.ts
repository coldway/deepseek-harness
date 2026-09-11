/**
 * OpenAI 兼容 API LLM 适配器插件。
 * 对接任何 OpenAI chat/completions 兼容的 API（model-proxy、vLLM、Ollama、LiteLLM 等），
 * 启动时从 /v1/models 动态获取可用模型及上下文窗口。
 *
 * Created by ops-agent on 2026/08/20
 * @module @deepseek-ai/dsh-llm-openai-api
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'

export const name = 'llm-openai-api'
export const inject = ['llm']

const PROVIDER = 'model-proxy'

export interface ModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

/** /v1/models API 返回的单个模型 */
interface RemoteModelObject {
  id: string
  owned_by?: string
  context_window?: number
  model_type?: string
}

export interface Config {
  baseURL: string
  apiKey: string
  /** 静态模型列表（作为 fallback，或补充远程未返回的字段） */
  models: ModelEntry[]
  /** 是否在启动时从 baseURL/models 动态获取模型列表（默认 true） */
  fetchModelsOnStartup?: boolean
  /** 仅加载指定类型的模型（如 ['chat']），为空则加载所有类型 */
  modelTypeFilter?: string[]
  /** 模型列表刷新间隔（秒），0 表示不自动刷新 */
  refreshIntervalSec?: number
  defaultContextWindow?: number
  maxTokens?: number
  streamIdleTimeoutMs?: number
  retryPolicy?: RetryPolicyConfig
}

const modelEntrySchema: z<ModelEntry> = z.object({
  id: z.string().required(),
  name: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
})

export const Config: z<Config> = z.object({
  baseURL: z.string().required().default('http://localhost:8000/v1'),
  apiKey: z.string().required().default('dummy'),
  models: z.array(modelEntrySchema).default([]),
  fetchModelsOnStartup: z.boolean().default(true),
  modelTypeFilter: z.array(z.string()).default(['chat']),
  refreshIntervalSec: z.number().min(0).default(300),
  defaultContextWindow: z.number().step(1).min(1).default(128000),
  maxTokens: z.number().step(1).min(1).default(16384),
  streamIdleTimeoutMs: z.number().min(1).default(300_000),
  retryPolicy: RetryPolicySchema,
})

/** OpenAI chat/completions 请求体（简化版） */
interface WireRequest {
  model: string
  messages: WireMessage[]
  tools?: WireTool[]
  temperature?: number
  max_tokens?: number
  stream: boolean
  stop?: string[]
}

interface WireMessage {
  role: string
  content?: string
  name?: string
  tool_calls?: WireToolCall[]
  tool_call_id?: string
  reasoning_content?: string
}

interface WireTool {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** 序列化 harness Message → OpenAI WireMessage */
function serializeMessages(options: GenerateOptions): WireMessage[] {
  const result: WireMessage[] = []
  if (options.system) {
    result.push({ role: 'system', content: options.system })
  }
  for (const msg of options.messages) {
    if (msg.role === 'user') {
      const text = msg.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('')
      if (!text) continue
      result.push({ role: 'user', content: text })
    } else if (msg.role === 'assistant') {
      const text = msg.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('')
      const toolCalls = msg.content
        .filter(b => b.type === 'tool-call')
        .map(b => ({
          id: String(b.id),
          type: 'function' as const,
          function: { name: b.name, arguments: b.arguments },
        }))
      const reasoning = msg.content
        .filter(b => b.type === 'reasoning')
        .map(b => b.text)
        .join('')
      const wireMsg: WireMessage = { role: 'assistant' }
      if (text) wireMsg.content = text
      if (toolCalls.length > 0) wireMsg.tool_calls = toolCalls
      if (reasoning && toolCalls.length > 0) wireMsg.reasoning_content = reasoning
      if (!wireMsg.content && !wireMsg.tool_calls) wireMsg.content = ''
      result.push(wireMsg)
    } else if ((msg.role as string) === 'tool') {
      const text = msg.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('')
      result.push({
        role: 'tool',
        tool_call_id: String(msg.content.find(b => b.type === 'tool-result')?.toolCallId ?? ''),
        content: text,
      })
    }
  }
  return result
}

function serializeTools(tools?: GenerateOptions['tools']): WireTool[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
}

/** 解析 OpenAI SSE delta 为 StreamChunk */
interface SseDelta {
  role?: string
  content?: string | null
  reasoning_content?: string | null
  tool_calls?: Array<{
    index: number
    id?: string
    function?: { name?: string; arguments?: string }
  }>
}

interface SseChoice {
  index: number
  delta: SseDelta
  finish_reason?: string | null
}

interface SseChunkData {
  id?: string
  object?: string
  choices?: SseChoice[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

class ModelProxyAdapter extends LlmAdapter {
  /** 从远程 /v1/models 获取并缓存的模型列表 */
  private _remoteModels: ModelEntry[] = []
  private _remoteLoaded = false

  constructor(private readonly cfg: {
    options: () => Config
    logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  }) {
    super()
  }

  /** 从 model-proxy /v1/models 获取可用模型列表 */
  async fetchRemoteModels(): Promise<ModelEntry[]> {
    const config = this.cfg.options()
    const url = `${config.baseURL}/models`
    try {
      const resp = await fetch(url, {
        headers: { authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!resp.ok) {
        this.cfg.logger.warn('获取远程模型列表失败: HTTP %d', resp.status)
        return []
      }
      const data = await resp.json() as { data?: RemoteModelObject[] }
      const remoteModels = (data.data ?? [])
        .filter((m) => {
          // 按类型过滤（默认只加载 chat 模型）
          const typeFilter = config.modelTypeFilter ?? ['chat']
          if (typeFilter.length === 0) return true
          return typeFilter.includes(m.model_type ?? 'chat')
        })
        .map(m => ({
          id: m.id,
          name: m.owned_by ? `${m.id} (${m.owned_by})` : m.id,
          contextWindow: m.context_window && m.context_window > 0
            ? m.context_window
            : config.defaultContextWindow ?? 128000,
        }))

      this._remoteModels = remoteModels
      this._remoteLoaded = true
      this.cfg.logger.info('从 model-proxy 获取到 %d 个模型', remoteModels.length)
      return remoteModels
    } catch (err) {
      this.cfg.logger.warn('获取远程模型列表异常: %s', err)
      return []
    }
  }

  /** 合并远程模型和静态配置模型（静态配置优先覆盖同名远程模型的字段） */
  private _getEffectiveModels(): ModelEntry[] {
    const config = this.cfg.options()
    const staticMap = new Map(config.models.map(m => [m.id, m]))

    if (!this._remoteLoaded || this._remoteModels.length === 0) {
      // 远程未加载或为空，退回静态配置
      return config.models.length > 0
        ? config.models
        : [{ id: 'agnes-2.5-flash', contextWindow: 128000 }]
    }

    // 以远程列表为基础，静态配置的字段优先覆盖
    const merged: ModelEntry[] = this._remoteModels.map((remote) => {
      const override = staticMap.get(remote.id)
      if (override) {
        return {
          ...remote,
          ...Object.fromEntries(
            Object.entries(override).filter(([, v]) => v !== undefined),
          ),
        } as ModelEntry
      }
      return remote
    })

    // 静态配置中有但远程没有的模型也保留
    for (const [id, entry] of staticMap) {
      if (!merged.some(m => m.id === id)) {
        merged.push(entry)
      }
    }

    return merged
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: PROVIDER, name: 'Model Proxy' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return resolveRetryPolicy(this.cfg.options().retryPolicy, 'llm-openai-api: retryPolicy')
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = this._getEffectiveModels()
    return Promise.resolve(models.map(m => ({
      provider,
      id: m.id,
      name: m.name ?? m.id,
      inputModalities: ['text' as const],
    })))
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const config = this.cfg.options()
    const models = this._getEffectiveModels()
    const entry = models.find(m => m.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: ['text' as const],
      context: {
        contextWindow: entry?.contextWindow ?? config.defaultContextWindow ?? 128000,
      },
      defaultMaxTokens: entry?.maxTokens ?? config.maxTokens ?? 16384,
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const config = this.cfg.options()
    const body: WireRequest = {
      model: options.model,
      messages: serializeMessages(options),
      tools: serializeTools(options.tools),
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: true,
      ...(options.stop ? { stop: options.stop } : {}),
    }

    let response: Response
    try {
      response = await fetch(`${config.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
          'accept': 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error: unknown) {
      if (options.signal?.aborted) throw error
      throw new LlmError(
        `Model Proxy API request to ${config.baseURL} failed`,
        'TRANSPORT',
        { cause: error },
      )
    }

    if (!response.ok) {
      let message = `Model Proxy API error (HTTP ${response.status})`
      try {
        const parsed = await response.json() as { error?: { message?: string } }
        if (parsed.error?.message) message = parsed.error.message
      } catch { /* 忽略 JSON 解析失败 */ }
      const code = response.status === 429 ? 'RATE_LIMIT'
        : response.status === 401 || response.status === 403 ? 'AUTH'
          : response.status >= 500 ? 'SERVER'
            : `HTTP_${response.status}`
      throw new LlmError(message, code, { status: response.status })
    }

    if (!response.body) {
      throw new LlmError('Model Proxy API returned no response body', 'EMPTY_RESPONSE')
    }

    yield* this.parseSseStream(response.body)
  }

  private async * parseSseStream(body: ReadableStream<Uint8Array>): AsyncIterable<StreamChunk> {
    const decoder = new TextDecoder()
    const reader = body.getReader()
    let buffer = ''
    let nextBlockIndex = 0
    let hasTextBlock = false
    let hasReasoningBlock = false
    let fullText = ''
    let fullReasoning = ''
    let usage: TokenUsage | undefined

    const toolCallStates = new Map<number, {
      blockIndex: number
      id: string
      name: string
      args: string
    }>()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = line.slice(6).trim()
            if (data === '[DONE]') {
              // 结束前发出 block-end 和 finish
              if (hasTextBlock) {
                yield { type: 'block-end', index: 0, block: { type: 'text', text: fullText } }
              }
              if (hasReasoningBlock) {
                const idx = hasTextBlock ? 1 : 0
                yield { type: 'block-end', index: idx, block: { type: 'reasoning', text: fullReasoning } }
              }
              for (const [, state] of toolCallStates) {
                yield {
                  type: 'block-end',
                  index: state.blockIndex,
                  block: {
                    type: 'tool-call',
                    id: state.id as never,
                    name: state.name,
                    arguments: state.args,
                  },
                }
              }
              if (usage) {
                yield { type: 'usage', usage }
              }
              const hasToolCalls = toolCallStates.size > 0
              yield {
                type: 'finish',
                reason: hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' },
              }
              return
            }

            let chunk: SseChunkData
            try {
              chunk = JSON.parse(data)
            } catch {
              continue
            }

            if (chunk.usage) {
              usage = {
                inputTokens: chunk.usage.prompt_tokens ?? 0,
                outputTokens: chunk.usage.completion_tokens ?? 0,
              }
            }

            const choice = chunk.choices?.[0]
            if (!choice) continue
            const delta = choice.delta

            // 文本内容
            if (delta.content) {
              if (!hasTextBlock) {
                hasTextBlock = true
                yield { type: 'block-start', index: 0, blockType: 'text' }
              }
              fullText += delta.content
              yield { type: 'text-delta', index: 0, text: delta.content }
            }

            // 推理内容
            if (delta.reasoning_content) {
              if (!hasReasoningBlock) {
                hasReasoningBlock = true
                const idx = hasTextBlock ? 1 : 0
                yield { type: 'block-start', index: idx, blockType: 'reasoning' }
              }
              fullReasoning += delta.reasoning_content
              const idx = hasTextBlock ? 1 : 0
              yield { type: 'reasoning-delta', index: idx, text: delta.reasoning_content }
            }

            // 工具调用
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                let state = toolCallStates.get(tc.index)
                if (!state) {
                  const blockIndex = nextBlockIndex++
                  if (hasTextBlock) nextBlockIndex = Math.max(nextBlockIndex, 1)
                  if (hasReasoningBlock) nextBlockIndex = Math.max(nextBlockIndex, 2)
                  const actualIdx = blockIndex + (hasTextBlock ? 1 : 0) + (hasReasoningBlock ? 1 : 0)
                  state = {
                    blockIndex: actualIdx,
                    id: tc.id ?? '',
                    name: tc.function?.name ?? '',
                    args: '',
                  }
                  toolCallStates.set(tc.index, state)
                  yield { type: 'block-start', index: state.blockIndex, blockType: 'tool-call' }
                }
                if (tc.id) state.id = tc.id
                if (tc.function?.name) state.name = tc.function.name
                if (tc.function?.arguments) {
                  state.args += tc.function.arguments
                  yield {
                    type: 'tool-call-delta',
                    index: state.blockIndex,
                    id: state.id as never,
                    name: state.name || undefined,
                    argumentsDelta: tc.function.arguments,
                  }
                }
              }
            }

            // finish_reason 处理
            if (choice.finish_reason) {
              if (hasTextBlock) {
                yield { type: 'block-end', index: 0, block: { type: 'text', text: fullText } }
                hasTextBlock = false
              }
              if (hasReasoningBlock) {
                const idx = 1
                yield { type: 'block-end', index: idx, block: { type: 'reasoning', text: fullReasoning } }
                hasReasoningBlock = false
              }
              for (const [, state] of toolCallStates) {
                yield {
                  type: 'block-end',
                  index: state.blockIndex,
                  block: {
                    type: 'tool-call',
                    id: state.id as never,
                    name: state.name,
                    arguments: state.args,
                  },
                }
              }
              if (usage) {
                yield { type: 'usage', usage }
                usage = undefined
              }
              const finishReason = choice.finish_reason
              yield {
                type: 'finish',
                reason: finishReason === 'tool_calls'
                  ? { kind: 'tool-calls' }
                  : finishReason === 'length'
                    ? { kind: 'max-tokens' }
                    : { kind: 'stop' },
              }
              return
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    // 流提前结束（没有 finish_reason 或 [DONE]）
    if (hasTextBlock) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: fullText } }
    }
    if (usage) {
      yield { type: 'usage', usage }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.logger.info('注册 OpenAI 兼容 LLM 适配器 (baseUrl=%s, provider=%s)', config.baseURL, PROVIDER)
  const adapter = new ModelProxyAdapter({
    options: () => config,
    logger: ctx.logger,
  })
  ctx.llm.registerAdapter([PROVIDER], adapter)

  // 启动时从 model-proxy 动态获取模型列表
  if (config.fetchModelsOnStartup !== false) {
    adapter.fetchRemoteModels().then((models) => {
      if (models.length > 0) {
        ctx.logger.info(
          '已从 model-proxy 加载 %d 个模型: %s',
          models.length,
          models.map(m => m.id).join(', '),
        )
      } else {
        ctx.logger.warn('model-proxy 未返回模型，使用静态配置 (%d 个)', config.models.length)
      }
    }).catch((err) => {
      ctx.logger.warn('启动获取模型列表失败: %s', err)
    })

    // 定时刷新模型列表
    const refreshSec = config.refreshIntervalSec ?? 300
    if (refreshSec > 0) {
      const intervalId = setInterval(() => {
        adapter.fetchRemoteModels().catch((err) => {
          ctx.logger.warn('定时刷新模型列表失败: %s', err)
        })
      }, refreshSec * 1000)

      // 插件销毁时清理定时器
      ctx.effect(() => () => clearInterval(intervalId))
    }
  }
}
