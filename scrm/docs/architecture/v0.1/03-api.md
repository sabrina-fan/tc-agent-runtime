# Java / Runtime 内部接口协议

> 历史协议，未实施。AI接口归属与新字段以[独立AI接口v1](../../agent-api/v1/README.md)为准，不继承本页的Java AI任务/入口设计。

版本：`contractVersion=1.0`；设计版本 v0.1。所有接口均为拟实现的新内部边界，不代表当前服务存在。

## 1. 真源与编码

方法、路径、请求/响应、枚举、状态码以 [OpenAPI](./contracts/openapi.json) 为唯一字段真源；该文件同时包含 Runtime 和 Java 门面的路由，部署时按 tag 分别暴露，不在同一服务实现全部路径。

协议统一 JSON、UTF-8；ID 为字符串；UTC 时间为 RFC3339；错误为 HTTP 非 2xx + Error 对象。Java 现有外部 `CommonResult` 在门面适配，内部协议不叠包 `code/data`。网络 HTTP 200 但 body 为失败不能被当成功。

根契约 `additionalProperties=false`，服务启动拒绝不支持的 contractVersion。v1 新增字段需双方兼容发布并更新生成类型/fixtures，不能依赖“JSON 自动忽略字段”实现兼容。破坏性修改使用 v2 路径。Runtime 不向 Java 泄漏 Mastra 原生 stream chunk、内部表和 run 对象，框架升级只改变适配器。

## 2. 路由归属

| 服务 | 方法与路径 | 行为 |
| --- | --- | --- |
| Runtime | `POST /internal/ai-runtime/v1/runs` | 接收已验证任务，持久化后返回 202；相同提交返回 200 和原快照 |
| Runtime | `GET /internal/ai-runtime/v1/runs/{runId}` | 获取权威执行快照与最终结构化结果 |
| Runtime | `GET /internal/ai-runtime/v1/runs/{runId}/events?afterSequence=0&limit=100` | 读取有序持久化事件；最多 200，过期游标返回 410 |
| Runtime | `POST /internal/ai-runtime/v1/runs/{runId}/cancel` | 取消为幂等操作；返回当前快照，已终结的状态不改变 |
| Java 门面 | `POST /internal/ai-business/v1/tasks/{taskId}/tool-grant` | Runtime 服务身份换取本任务短期只读授权 |
| Java 门面 | `GET /internal/ai-business/v1/tasks/{taskId}/context` | 用 task grant 读取受控上下文；若版本已失效则 409 |
| Java 门面 | `POST /internal/ai-business/v1/tools/invoke` | 窄工具的类型化联合协议，按 toolName 验证 input/data |

Runtime 三类读取/取消操作的服务 JWT 都必须绑定任务范围。Java grant/context/invoke 的授权规则见安全文档；OpenAPI 的 bearerAuth 名称不表示三类 token 可互换，必须按操作固定 audience 和权限。

## 3. 完整时序

```mermaid
sequenceDiagram
  participant UI as 老师端
  participant J as Java任务服务
  participant R as Runtime
  participant B as Java业务门面
  participant M as 模型
  UI->>J: 请求候选（沿用业务入口）
  J->>J: 校验身份/归属，事务保存task+outbox，分配runId
  J-->>UI: taskId与排队状态
  J->>R: POST runs（同幂等key可重投）
  R->>R: 事务写账本+待执行job
  R-->>J: 202 QUEUED
  R->>B: 服务身份换取task grant
  R->>B: context / 只读工具
  B-->>R: 受限数据、证据与版本
  R->>M: 有界模型调用
  M-->>R: 候选/工具请求
  R->>R: 校验并事务保存结果、终态、事件
  J->>R: GET snapshot/events（可断线重读）
  J->>J: 核验代次、新鲜度、规则，保存候选
  J-->>UI: 可审核候选/追问/转人工状态
  UI->>J: 采用或修改
  J->>J: 重新校验与发送流程
```

首期 Java 活跃任务轮询建议 1 秒起、无变化退避至 3 秒，加抖动并集中调度；不是时延 SLA。每个任务一个同步 owner，按预期试用并发实测。终态任务停止普通轮询，用量未最终确认时由独立低频对账流程补齐。

## 4. 业务与结构约束

- `scope` 与 JWT claims 必须一致，并由 Java 从权威身份生成，不能使用前端直接传来的 tenant header 作为来源。
- `versions` 和 courseRef 代表输入快照。Java context 返回的版本必须匹配创建输入；不一致时返回 STALE_INPUT，Java 关闭旧代次后决定创建新任务/代次。
- `modelPolicyId` 是版本化路由策略，由 Java 按租户权益选择；Runtime 解析已配置允许项，具体模型/备用及 secret 不通过本请求正文下发。
- `requestedCandidateCount` 是目标备选方案数（1 或 3），不是对学员实际发送消息数。安全过滤后可少于目标，但 PROPOSE_REPLY 至少一个候选；记录 CANDIDATE_COUNT_REDUCED 警告。
- 每个候选至多四条消息，每条正文首期上限 500 个 Unicode 字符；空白正文不通过语义检查。仅用 Java resourceRef 关联资料，发送时重新授权，不能直接包含临时访问 URL。
- 每个候选须覆盖全部 issues；每个 messageId/issueId/evidenceId 在结果内唯一，引用可解析，coverage 不得引用其他候选消息。schema 之外的关系检查由两端契约校验器执行。
- 输出中的 assetReleaseId/policyVersion/ownerVersion 等必须回显输入版本；实际模型、工作流、Prompt/Skill 版本另行记录。引用只允许来自本任务实际返回的证据集合。
- NEEDS_INPUT 可以附老师可审阅的澄清候选，HANDOFF 可以附建议措辞；Java 必须保留真实 disposition，不能因 candidates 非空就映射为已解决。
- 工具 envelope 的 taskId/generation/toolCallId 由适配器注入；LLM 只看到 input。相同 toolCallId 不同参数返回 409。相同调用重放返回已授权的原结果或经版本检查后的 STALE_INPUT，不偷偷用过期 cache。

## 5. 事件与结果

事件只提供 `QUEUED / RUNNING / PROGRESS / CANCEL_REQUESTED / SUCCEEDED / FAILED / CANCELLED / EXPIRED`，不暴露思维链。`PROGRESS` 的 phase 为业务可理解阶段，无原始 token/tool payload。

每个 run 的 sequence 从 1 递增；快照 eventSequence 是同一事务可见的最新事件。分页返回 nextSequence/hasMore，客户端先拉完分页，再继续等待。重复事件按 `(runId,sequence)` 去重，不用 occurredAt 排序。无新事件返回空数组和原游标。

最终候选只从 RunSnapshot.result 取得，事件不携带第二份最终文本。收到终态事件后读取快照；对账发现快照已终态但漏读事件，同样正常完成。usageRevision 可在终态后递增，但不得改变候选或执行终态。

## 6. 错误与恢复

| HTTP | code | 调用方动作 |
| --- | --- | --- |
| 400 | INVALID_REQUEST / CONTRACT_VERSION_UNSUPPORTED | 修正输入，不自动重试 |
| 401 | UNAUTHENTICATED | 服务认证失败；不要模型重试 |
| 404 | RESOURCE_NOT_FOUND | 不存在或无权访问；审计区分实际原因 |
| 409 | IDEMPOTENCY_CONFLICT / STALE_INPUT / TASK_NOT_ACTIVE | 对账或关闭旧任务，不创建隐式新代次 |
| 410 | EVENT_CURSOR_EXPIRED | 获取快照重新校准 |
| 422 | CAPABILITY_UNAVAILABLE | 返回人工兜底或调整已授权配置 |
| 429 | QUOTA_EXCEEDED / RUNTIME_BUSY | 根据 Retry-After 与 deadline 有界重试 |
| 503 | DEPENDENCY_UNAVAILABLE | 在总 deadline 内退避；无结果不能标完成 |

`Error.retryable` 只是建议，不能覆盖截止时间/配额/权限规则。业务资料缺失、未知学情以结构化工具结果的 UNAVAILABLE/PARTIAL 表达；权限异常使用非 2xx，不伪装成空数据。

执行中失败保存在 snapshot.error（如 MODEL_ERROR / OUTPUT_INVALID / DEADLINE_EXCEEDED / RECOVERY_FAILED），GET 仍为 HTTP 200，因为成功读取了失败任务。执行失败不通过无限重投 POST runs 重跑；需要新生成由 Java 显式增加 generation。

## 7. Trace、用量与版本

透传 traceparent；taskId/generation/runId 在 Java、Runtime、工具日志一致。记录检索问题/结果 ID、工具名/脱敏参数与状态、证据集合、校验拒绝原因、模型实际 ID、Token、每步时延、队列等待、错误和取消结果。老师修改/采用/成功发送由 Java 回连同一候选，用于后续质量分析。

不记录私密思维链、授权 header 或全量原始聊天。业务 query/摘录按数据最小化策略保存。Provider 报价和实际费用缺失时不伪造金额；用量 UNKNOWN 与 PROVISIONAL 必须保留。接口传入的 output token 限额由跨尝试预算控制，不能给每次重试重新发满预算。

## 8. 外部 Java API 的适配

保留老师端现有入口和业务响应形态，通过 Java RuntimeClient / ReplyExecutionPort 替换旧完整推理调用。现有三候选 UI、候选读取、采用留痕、推送与发送路由需迁入后逐项映射，本设计不凭空发布另一套外部路径。

Java 负责把内部执行状态转换成当前 UI 可以识别的排队、生成中、可审阅、需补充、转人工、过期和失败。没有 UI 设计变更的首期沿用现有设计系统；若需新工作台，另行完成可查看设计系统和布局/全状态设计后实施。
