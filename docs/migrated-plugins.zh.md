# 扩展插件清单

> 更新日期: 2026-09-12
>
> 这些插件来源于 `ops-agent-dsh` 项目，作为独立 cordis 插件集成到 deepseek-harness，
> **不修改任何原生包代码**。通过 `cordis.patch.yml` 声明式启用。

## 插件总览

| 包名 | 位置 | 来源 | 功能 | 外部依赖 |
|---|---|---|---|---|
| `@deepseek-ai/dsh-llm-openai-api` | `packages/llm/llm-openai-api` | `ops:llm-openai-api` | OpenAI 兼容 LLM 适配器 | 无 |
| `@deepseek-ai/dsh-tool-utils` | `packages/util/tool-utils` | `ops:tool-ops-utils` | 时间/JSON/Base64/Hash 工具 | 无 |
| `@deepseek-ai/dsh-tool-service-ctl` | `packages/util/tool-service-ctl` | `ops:tool-ops-service-ctl` | lmgr 服务管理工具 | 无 |
| `@deepseek-ai/dsh-tool-reminder` | `packages/schedule/tool-reminder` | `ops:tool-ops-reminder` | 定时提醒 | 无 |
| `@deepseek-ai/dsh-auto-workspace` | `packages/workspace/auto-workspace` | `ops:auto-workspace` | 自动工作区创建 | 无 |
| `@deepseek-ai/dsh-im-dingtalk` | `packages/im/im-dingtalk` | `ops:im-dingtalk` | 钉钉机器人 Stream 集成 | `dingtalk-stream` |
| `@deepseek-ai/dsh-im-feishu` | `packages/im/im-feishu` | `ops:im-feishu` | 飞书 WebSocket 集成 | 无 |
| `@deepseek-ai/dsh-im-notify` | `packages/im/im-notify` | `ops:im-notify` | 通知推送 HTTP API | 无 |
| `@deepseek-ai/dsh-client-ui-conversation-chat` | `packages/client/ui-conversation-chat` | `ops:ui-conversation-chat` | 纯 Chat 对话 UI（fork） | 无 |

## 零侵入设计

- 全部 9 个插件均为独立包，不修改任何现有包（`dsh-llm`、`dsh-tools`、`dsh-agent` 等）的代码
- 8 个后端插件为独立 cordis 插件，通过 `inject` 声明依赖
- 1 个前端 fork（`ui-conversation-chat`）复制自原版 `ui-conversation`，独立存在，通过 `cordis.patch.yml` 替换原版
- 唯一涉及的现有文件修改：`tsconfig.client.json` + `tsconfig.base.json` 添加 project references 和 paths（仅影响构建）
- 所有插件均通过 `cordis.patch.yml` 启用，不改变默认 bundle 行为

## 各插件详情

### 1. llm-openai-api

**功能**: 对接任何 OpenAI chat/completions 兼容 API。

**特性**:
- 启动时从 `/v1/models` 动态获取模型列表
- 定时刷新模型列表（默认 5 分钟）
- 支持流式输出、tool_calls、reasoning_content
- 静态/动态模型列表合并策略

**配置**:
```yaml
- id: llm-openai-api
  name: '@deepseek-ai/dsh-llm-openai-api'
  config:
    baseURL: 'http://localhost:8000/v1'
    apiKey: 'your-api-key'
    fetchModelsOnStartup: true
    modelTypeFilter: ['chat']
    refreshIntervalSec: 300
    defaultContextWindow: 128000
    maxTokens: 16384
```

### 2. tool-utils

**功能**: 5 个实用工具。

**工具列表**:
- `timestamp_convert` — 时间戳 ↔ 日期互转（北京时间）
- `json_format` — JSON 美化格式化
- `base64_codec` — Base64 编码/解码
- `hash_text` — MD5/SHA1/SHA256 哈希
- `current_time` — 获取当前时间（CST/UTC/时间戳）

**配置**:
```yaml
- id: tool-utils
  name: '@deepseek-ai/dsh-tool-utils'
```

### 3. tool-service-ctl

**功能**: 通过 lmgr CLI 管理本地服务。

**工具列表**:
- `list_services` — 列出所有服务状态
- `start_service` — 启动指定服务
- `stop_service` — 停止指定服务
- `restart_service` — 重启指定服务
- `service_logs` — 查看服务日志

**配置**:
```yaml
- id: tool-service-ctl
  name: '@deepseek-ai/dsh-tool-service-ctl'
  config:
    lmgrPath: '/path/to/lmgr'
    cmdTimeout: 30
```

### 4. tool-reminder

**功能**: 轻量定时提醒（内存存储，进程重启后丢失）。

**工具列表**:
- `set_reminder` — 设置提醒（如 "5m", "1h30m"）
- `list_reminders` — 列出所有提醒
- `cancel_reminder` — 取消提醒

**配置**:
```yaml
- id: tool-reminder
  name: '@deepseek-ai/dsh-tool-reminder'
```

### 5. auto-workspace

**功能**: 纯 Chat 模式下自动创建默认工作区，避免用户手动选择。

**配置**:
```yaml
- id: auto-workspace
  name: '@deepseek-ai/dsh-auto-workspace'
```

### 6. im-dingtalk

**功能**: 钉钉机器人集成，通过 Stream 模式接收消息并回复。

**依赖**: `dingtalk-stream` (npm)

**配置**:
```yaml
- id: im-dingtalk
  name: '@deepseek-ai/dsh-im-dingtalk'
  config:
    clientId: 'your-dingtalk-app-id'
    clientSecret: 'your-dingtalk-app-secret'
```

### 7. im-feishu

**功能**: 飞书机器人集成，WebSocket 长连接 + 流式卡片回复。

**配置**:
```yaml
- id: im-feishu
  name: '@deepseek-ai/dsh-im-feishu'
  config:
    appId: 'your-feishu-app-id'
    appSecret: 'your-feishu-app-secret'
```

### 8. im-notify

**功能**: 暴露 HTTP API 供本地服务推送 IM 通知。

**端点**: `POST /api/internal/notify`

**依赖**: 需要 `im-dingtalk` 插件同时启用（复用其发送能力）

**配置**:
```yaml
- id: im-notify
  name: '@deepseek-ai/dsh-im-notify'
  config:
    enabled: true
    host: '127.0.0.1'
    port: 9094
    adminUserId: 'default-dingtalk-user-id'
```

### 9. ui-conversation-chat（fork 型插件）

**功能**: 从 `@deepseek-ai/dsh-client-ui-conversation` fork，提供纯 Chat 模式的对话 UI。

**与原版差异**:

| 类别 | 变更 |
|---|---|
| 删除 slot | `conversation.hero.brand.mark`（品牌标记） |
| 删除 slot | `conversation.session.header.lineage`（会话血缘） |
| 删除 slot | `conversation.input.attachments`（附件上传入口） |
| 删除 slot | `conversation.message.images`（消息图片渲染） |
| 简化文件打开 | 移除 FileOpenErrorDialog，改为静默吞错 |
| 新增行为 | 强制 sidebar flat 视图（隐藏 workspace 分组头） |
| 新增行为 | 自动连接第一个可用工作区 |

**启用方式**: 通过 `cordis.patch.yml` 覆盖原版 `ui-conversation` 行：

```yaml
# 禁用原版对话组件
- id: ui-conversation
  disabled: true

# 启用纯 Chat 版本
- insert:
    - id: ui-conversation-chat
      name: '@deepseek-ai/dsh-client-ui-conversation-chat'
```

**注意**: 这是唯一一个 fork 型插件（88 文件），原版 `ui-conversation` 升级时需手动同步差异。

## 启用示例（完整 patch 片段）

```yaml
# cordis.patch.yml — 在 bundle/web-app 的 patch 中追加

# 如果需要纯 Chat 模式，禁用原版对话 UI
- id: ui-conversation
  disabled: true

- insert:
    # 纯 Chat 对话 UI（替换原版 ui-conversation）
    - id: ui-conversation-chat
      name: '@deepseek-ai/dsh-client-ui-conversation-chat'

    # LLM: 对接本地 model-proxy
    - id: llm-openai-api
      name: '@deepseek-ai/dsh-llm-openai-api'
      config:
        baseURL: 'http://localhost:8000/v1'
        apiKey: 'dummy'

    # 工具集
    - id: tool-utils
      name: '@deepseek-ai/dsh-tool-utils'

    - id: tool-service-ctl
      name: '@deepseek-ai/dsh-tool-service-ctl'

    - id: tool-reminder
      name: '@deepseek-ai/dsh-tool-reminder'

    # IM 集成（可选）
    - id: im-dingtalk
      name: '@deepseek-ai/dsh-im-dingtalk'
      config:
        clientId: !!js process.env.DINGTALK_CLIENT_ID
        clientSecret: !!js process.env.DINGTALK_CLIENT_SECRET

    - id: im-notify
      name: '@deepseek-ai/dsh-im-notify'
      config:
        port: 9094
```

## 变更记录

| 日期 | 操作 | 提交 |
|---|---|---|
| 2026-09-12 | 新增 8 个后端扩展插件 | `a2c6c5ee` |
| 2026-09-12 | 新增 ui-conversation-chat 前端 fork | `c155eecd` |
