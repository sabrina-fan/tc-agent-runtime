# 商品 MCP 接入实施拆票

依据：`docs/spec-catalog-mcp-integration.md`。每票独立可验收，按顺序执行；1~5 用 mock MCP server，6 起接真实服务。

## 票 1：mock MCP server + 客户端骨架

- 产出：`scripts/mock-catalog-mcp.mjs`（Streamable HTTP，含三工具、Bearer 校验、限流 6 次/轮、2 秒超时、结构化错误、20 条上限）；`src/catalog-mcp.ts` 客户端（`CATALOG_MCP_URL`/`CATALOG_MCP_TOKEN` 环境变量，requestId/sessionId 注入参数，调用日志）。
- 测试（TDD）：未带令牌 401；工具发现返回 3 个工具；search_products 正常返回与结构化错误；requestId 限流第 7 次拒绝。
- 验收：mock server 起停脚本可用；客户端单测全绿。

## 票 2：mastra 工具挂载 + Agent 集成

- 产出：三工具包装为 mastra tool 挂到 commerce-seller Agent；`agents.json`/加载逻辑支持 MCP 开关。
- 测试（TDD）：合成模型下选品 prompt 触发工具调用；操作类 prompt 不触发；工具错误以结构化结果回给模型。
- 验收：回归现有测试全绿；Agent 可带工具完成一轮选品对话。

## 票 3：提示词 v0.5（两态适配段）

- 产出：`prompts/commerce-seller.v0.5.md`——「已接入货盘」适配段（选品只走 MCP、每轮自限 ≤3 次、只报商品 ID、价格佣金不进回答、查不到不编造）+ 保留「未接入货盘」段；加载层按环境变量两态注入。
- 测试（TDD）：配置/未配置两种状态加载到对应适配段；0.x 闸门文本不变。
- 验收：未配置 MCP 时行为与 v0.4 一致（跑十题对比不劣化）。

## 票 4：输出闸门扩展（禁价格佣金 + ID 记号）

- 产出：`agent-config.ts` 出口检测新增：回答含工具返回的价格/佣金数字（分/元）→ 重生成一次 → 仍命中走兜底；商品 ID 固定记号格式校验。
- 测试（TDD）：带价格数字回答触发重写；干净回答原样通过；记号缺失/格式错触发重写。
- 验收：现有 20 题验收集 + 新增选品题集全干净。

## 票 5：真跑验收 + Excel 导出

- 产出：mock 下选品题/操作题/降级题批量脚本 + 验收 Excel；工作日志。
- 验收：spec 第 5 节验收标准 1~3、5 全过。

## 票 6：真实服务联调（依赖小它就绪）

- 前置：小它给令牌 + 我方 IP 加白；`/mcp/assistant` 可达（内网或公网 HTTPS）。
- 产出：真实环境变量配置（密钥不入仓库）；连通性冒烟脚本；与小它契约测试对齐（令牌拒绝、limit≤20、每轮 6 次、审计哈希不含完整提问）。
- 验收：spec 验收标准 4；10 题真实选品回答导出 Excel 评审。
- **实施记录（2026-12-10）**：已拿到小它仓库（feature/sunwentong@96f9488）源码，完成客户端契约对齐：
  - 端点：`http://172.17.0.14:3000/mcp/assistant`（公司内网直连，无反代），部署后监听 0.0.0.0。
  - 经 SDK 1.32.2 服务端源码核实：无状态模式**不强制 initialize 握手**，`tools/call` 可直达，保留轻量 JSON-RPC 客户端，不引入官方 SDK（偏离原方案，更省依赖）。
  - 客户端适配：Accept 必须双类型（`application/json, text/event-stream`，否则 406）；响应为 SSE 流需解析 `event: message`；工具失败是 HTTP 200 + `isError:true` + 数字错误码（41004/41001/42901），归一为可读 type；`requestId` 每次调用刷新（真实服务按 requestId 限流 6 次，进程固定值第 7 次起必挂）。
  - 数据形状：商品 id 数字、`salePriceCents/Yuan` 双份、`coverImageUrl`、分区内嵌 `[{id,name}]`；`get_product` 入参 `id`（正整数）、search 的 `sectionId` 为数字；`product_not_found` 特判为「查无此商品」，`product_offline` 特判为下架标记，都不计入降级失败连击。
  - mock 重写为真实契约模拟器（SSE/isError/Accept 校验/双限流），单测与 e2e 全量回归通过。
  - 待办：拿真实 token 后配 `CATALOG_MCP_TOKEN`（不入仓库）→ 冒烟 → 10 题真跑导出验收。

## 票 7：聊天服务壳（AgentGateway 真实 provider 实现）

- 契约来源：小它 spec(1)「AgentGateway」节 + SSE 事件定义（`meta/delta/cards/suggestions/done/error`），实现为可替换上游的真实模型 provider。
- 产出：`scrm/runtime/src/server/`（HTTP 服务，SSE 流式）——接收 requestId、sessionId、脱敏 userId、问题、完整历史（≤200 条）→ 中台压缩为最近 5 轮最终回答（复用已留档的 buildMessages 思路）→ 调带货 Agent → 按 SSE 事件序输出：`meta`（requestId 等）、`delta`（增量文本）、`cards`（仅商品 ID）、`suggestions`（追问 1~2 条，复用已验收的 followup-suggestions）、`done`（最终消息 + usage）。
- 约束：中台不落自有会话存储（ADR 0001 决策 3：sessionId 缓存仅作优化）；requestId 幂等/停止/重试由小它 BFF 负责，中台每轮独立；错误返回 `error` 事件（code、message、retryable）。
- 测试（TDD）：事件顺序正确性（meta 先于 delta 先于 done）；历史压缩丢 tool/system 且 ≤5 轮；中台内部错误 → retryable error 事件且流正常收尾；cards 只含 ID 不含字段。
- 验收：本地 curl/模拟 BFF 走通全事件流；与小它 mock 契约测试互认。

## 票 8：与小它 BFF 联调聊天链路（依赖票 6、7 + 小它就绪）

- 前置：小它 BFF 可调用中台服务（网络可达 + 令牌/白名单）；双方契约字段冻结。
- 产出：联调记录；问题清单（事件序、超时、停止、重试、卡片水合、降级路径）逐条闭环；验收 Excel。
- 验收：小它侧 E2E 场景（流式、停止、重试、卡片跳转、会话切换）涉及中台的部分全部通过；MCP 不可用时中台走降级回答、BFF 侧无脏卡片。

## 风险与备注

- 每轮全量/多次检索增加延迟与 token，工具调用自限 ≤3 次作缓冲；后续商品量大再谈「先筛后给」。
- 占位 requestId/sessionId 在接 AgentGateway 时必须替换为 BFF 注入值（票 6 后 review 一次）。
