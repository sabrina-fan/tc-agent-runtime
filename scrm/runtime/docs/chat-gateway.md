# 聊天服务壳（票 7）：小它 AgentGateway 契约的真实模型 provider

中台提供一个可被小它 BFF 调用的 HTTP/SSE 服务，实现小它已定义的 AgentGateway 契约；
协议改动需与小它同步评审，本模块不单方面扩展协议字段。

## 接口

`POST /agent/chat`（JSON 请求体）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `requestId` | string | 幂等键（必填，缺失/为空 → 400 `MISSING_REQUEST_ID`） |
| `sessionId` | string | 会话 ID（可缺省，透传进 `meta` 事件） |
| `userId` | string | 脱敏后的学员 ID（可选） |
| `question` | string | 学员当前问题（必填，缺失 → 400 `MISSING_QUESTION`） |
| `history` | `{ role, content }[]` | 本次会话完整历史，≤200 条；结构非法 → 400 `INVALID_HISTORY` |

Header 可带 `Authorization`（预留校验位）。配置 `GATEWAY_TOKEN` 后要求 `Authorization: Bearer <token>`，否则 401 `AUTH_REQUIRED`。

### 响应：SSE 事件流

事件顺序固定：`meta → delta* → cards(可选) → suggestions(可选) → done`；出错时发 `error` 后结束。
每帧格式：`event: <type>\ndata: <完整事件 JSON>\n\n`。

| 事件 | 载荷 | 说明 |
| --- | --- | --- |
| `meta` | `{ requestId, sessionId }` | 首个事件，回显请求标识 |
| `delta` | `{ text }` | 回答文本增量；generate 是一次性的，按句切分（长句再按 40 字补切），拼接可还原全文 |
| `cards` | `{ cards: [{ productId }] }` | 仅当回答含 `[商品:<id>]` 记号时发出；去重、最多 2 个；只含商品 ID，价格佣金不进 cards，卡片字段由 BFF 用真实数据水合。记号本身保留在 delta/done 文本里，由 BFF 剥离渲染 |
| `suggestions` | `{ suggestions: string[] }` | 继续追问建议，最多 2 条（复用 followup-suggestions 能力）；**错误/拒答类回答不生成**（不发该事件）；生成器任何失败静默降级为空数组 |
| `done` | `{ text }` | 本次完整回答文本 |
| `error` | `{ code, message, retryable }` | `GENERATION_FAILED`（模型/网络异常，retryable=true）、`EMPTY_ANSWER`（空回答，retryable=false） |

### 错误码

- 请求体问题（HTTP 400，不走 SSE）：`MISSING_REQUEST_ID` / `MISSING_QUESTION` / `INVALID_HISTORY` / `INVALID_REQUEST` / `INVALID_JSON`
- 400 类之外：405 `METHOD_NOT_ALLOWED`、404 `NOT_FOUND`、401 `AUTH_REQUIRED`、500 `INTERNAL_ERROR`
- SSE 内：`GENERATION_FAILED`、`EMPTY_ANSWER`

## 会话压缩规则

- history 由 BFF 传全量（≤200 条）；超过 200 条只取最近 200 条再压缩。
- 只保留 role 为 `user` / `assistant` 的消息（system/tool 等角色丢弃），即每轮的最终回答。
- 最多保留最近 5 轮 + 当前问题；被切掉那一轮的 assistant 回答一并丢弃。
- 中台不落自有会话存储、无状态，每轮独立处理。

## 与 BFF 的分工边界

| 职责 | 归属 |
| --- | --- |
| requestId 幂等缓存、重试冲突、停止信号 | 小它 BFF（中台同一 requestId 重复调用按新请求处理） |
| 卡片字段水合、在售校验、记号剥离渲染 | 小它 BFF |
| 商品查询（catalog-products MCP 工具）、出口质检（价格/记号/泄漏检测与兜底） | 中台 Agent（现有 agent-config 闭环） |
| 追问建议生成 | 中台（followup-suggestions，失败静默） |

## 代码位置与启动

- `src/chat-gateway.ts`：`createChatGateway({ agent, followup?, token?, ... })` → `{ handleChat, requestHandler }`；核心逻辑产出 `GatewayEvent[]`，与 SSE 传输解耦。
- `scripts/chat-gateway-server.mjs`：独立启动入口，`node --import tsx scripts/chat-gateway-server.mjs`，端口取 `GATEWAY_PORT`（默认 8787），Agent 由 `loadAgentConfig` / `createConfiguredAgents` 现有链路组装，可用 `GATEWAY_AGENT_ID` 指定。
- 测试：`src/chat-gateway.test.ts`（合成模型 + 本地 mock，绝不打真实外部服务）。

### 已知简化/假设

- delta 为一次性切分而非真流式（generate 本身非流式），事件序与契约一致。
- `userId` 仅透传不做校验；`Authorization` 仅做预留 Bearer token 比对，未接鉴权体系。
- `[商品:<id>]` 记号保留在回答文本中（BFF 负责剥离）；cards 只承载 productId。
