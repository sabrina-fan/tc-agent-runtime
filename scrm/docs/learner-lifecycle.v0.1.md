# 学员生命周期仿真 v0.1

本版本在隔离服务内补齐按学员串行事件、持久对话状态、独立学员状态 Agent、模拟收件箱及任务回执。所有业务动作只写本地模拟账本。

```mermaid
flowchart LR
  E[学员事件 HTTP] --> Q[学员串行队列与持久事件账本]
  Q --> A[答疑 Agent]
  B[模拟个人权益与已发布营期通知 HTTP] --> A
  R[251 案例 Top20 与课程 Skill] --> A
  M[当前学员共享记忆] --> A
  A --> C[暂存答复]
  Q --> S[学员状态 Agent]
  S --> V[来源、结构、版本与过期校验]
  V --> D[(SQLite 状态真源)]
  C --> T[原子提交事件、状态与模拟投递]
  D --> T
  T --> I[模拟收件箱与任务回执]
  T --> W[Mastra resource Working Memory 投影]
  D --> M
```

## 职责与持久化

- 一个状态 Agent 实现服务所有学员；每位学员的状态按 `runId + tenantId + studentId + campId` 隔离。`threadId` 变化不清空画像。本地评测的 runId 用于防止批次污染，生产身份方案尚未接入。
- 状态 Agent 仅提出画像、学情自述、未决事项、短期情绪及内部风险变更。每项变更必须引用当前学员消息的连续原文；推断单独标记。权益、订单、余额与敏感债务细节不能成为教学记忆。
- SQLite 保存事件、历史消息、记忆版本、模拟投递、任务及回执，事务提交。LibSQL/Mastra 的 resource Working Memory 保存可重建、可跨会话读取的共享记忆投影，不作为业务事实真源。
- 答疑只读取共享记忆。风险和 AI 推断保留在内部视图。情绪最多 24 小时，风险观察最多 168 小时。更正保留旧版本，撤回使源消息及对应记忆失效。
- 当前近期窗口最多 12 条文本消息。长记忆最多注入 20 条共享摘要；完整版本仍保留。未启用 Semantic Recall 或 Observational Memory，避免引入第二个后台写入者。

## 事件和接口

固定入口 `http://127.0.0.1:12086`。除 `/health` 外均需本机 worker Bearer，令牌仅在私有运行目录保存。拒绝浏览器跨站请求。

| 接口 | 用途 |
| --- | --- |
| `POST /local/lifecycle/v1/events` | 提交学员消息、SOP、清空近期窗口、撤回、任务回执 |
| `GET /local/lifecycle/v1/state` | 当前共享/内部记忆、版本与近期历史 |
| `GET /local/lifecycle/v1/inbox` | 本次仿真的模拟投递 |
| `GET /local/lifecycle/v1/tasks` | 预约任务及最近回执证据 |

查询均显式带 `runId/tenantId/studentId/campId`，服务只接受配置绑定的学员身份；模型工具不能自行指定其他学员。

事件包含 `eventId/sequence/occurredAt/threadId/kind/question/images` 等字段。同一身份必须连续序号、时间不倒退。同一 eventId 同载荷重试返回原结果；改载荷、跳号、未解决的前置失败均拒绝。失败后调用方使用相同事件与 `X-Retry-Failed: 1` 显式恢复。成功生成的答复和状态提案分别缓存，避免恢复时重复调用模型或重复投递。

当前是单进程串行队列、持久事件账本及单写入者锁。重启后需调用方重交未完成事件；不宣称已实现跨机器队列、自动恢复图片任务或生产多副本运行。

## 模拟业务

- 标准课程 SOP 作为事件直接投递，不调用答疑模型。资源卡片只代表本地模拟资源可用。
- 学员问题经真实 HTTP 答疑入口，再经实际模型与工具调用生成回复。权益、分项权限和课表通过本学员绑定的 HTTP 工具查询；不能用历史老师答复或记忆替代。
- 个人套餐与日期、分项开通状态为明确的人工模拟；正式订单、剩余量、真实会员状态、正式教学周历和结营未核实。
- 真人语音诉求可创建本地预约任务，初态 `pending`。重复诉求复用已有开放任务；确认必须提供具体时间与回执证据，终态不能重新打开。登记不会拨号或发企微。

## 回放与验证

252 前 20 个真实学员事件与 3 个 SOP 依时间串行处理。同时间优先学员问题。只使用当时已发布的通知和逐轮累积的记忆；原老师非 SOP 回答及后续信息不进入主线。当前三张实际模型图片按源文件 SHA256 检查。

251 检索库使用独立副本，固定 Top20；库是完整历史案例库，可能包含晚于问题日期的材料，不称为前瞻时间留出。构造机制探针与真实主线分开，不能混成业务通过率。

真实模型请求先落私有脱敏 wire 证据，再同步本机 Langfuse 并读回输入、输出和 usage。每个已提交事件另有实验条目、检索与工程评分；没有老师业务金标。同步失败只补同步，不为补日志重跑模型。

```sh
cd scrm/runtime
pnpm lifecycle --command prepare
pnpm lifecycle --command serve --port 12086
pnpm lifecycle --command pilot --port 12086 --limit 20
pnpm lifecycle --command sync
pnpm test:lifecycle
```

私有运行根：`/Users/siyudeng/.local/state/scrm-agent-runtime/camp252-lifecycle-runtime-2026-11-10`。代码与输入版本第一次运行前冻结；真实模型运行后修改实现需换运行根，保留失败和旧证据。

工程测试使用真实 HTTP、SQLite 与 Mastra LibSQL，只替换付费模型边界；覆盖并发幂等、冷启动召回、隔离、证据校验、纠错撤回、短期过期、任务回执、权限过期、失败恢复和 SOP。另做禁用持久写入的负向测试，证明确会捕获记忆失效。
