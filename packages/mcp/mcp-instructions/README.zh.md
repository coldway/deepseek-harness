# @deepseek-ai/dsh-mcp-instructions

将 MCP 服务的使用指令注入到 Agent 系统提示词中，无需修改 `@deepseek-ai/dsh-mcp-client` 核心代码。

## 动机

当 MCP 服务暴露工具（如 `skill_search`、`skill_activate`）时，Agent 需要知道**何时**以及**如何**调用它们。MCP 协议定义了 `instructions` 字段，但客户端可能不会自动将其注入系统提示词。

本插件填补了这个空白：通过部署配置向系统提示词添加一段文本，告诉 Agent 某个 MCP 服务工具的路由规则。

## 使用方式

在 `cordis.patch.yml` 中添加：

```yaml
plugins:
  - id: mcp-skill-instructions
    name: '@deepseek-ai/dsh-mcp-instructions'
    config:
      serverName: skill-registry
      order: 50
      instructions: >-
        你已连接到 Skill Registry 服务。
        收到用户请求后，优先调用 mcp__skill-registry__skill_search 搜索匹配的 Skill...
```

## 配置项

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `instructions` | string | 是 | — | 注入的文本。`{{serverName}}` 会被替换为服务名。 |
| `serverName` | string | 是 | — | MCP 服务名称，用于日志和占位符替换。 |
| `fetchUrl` | string | 否 | — | 远程端点，动态拉取 instructions。 |
| `order` | number | 否 | 50 | 系统提示词中的排序（persona = 0）。 |

## 设计原则

- **零侵入**：不修改 `dsh-mcp-client` 内部实现
- **声明式**：所有配置通过 patch YAML 管理
- **容错**：`fetchUrl` 失败时回退到静态 `instructions`
- **可组合**：可为不同 MCP 服务创建多个实例
