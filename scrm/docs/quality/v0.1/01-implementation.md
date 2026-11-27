# 实现设计、版本与证据 v0.1

状态：实施提案，未实现/未联调。字段与接口是本期逻辑设计，尚未取代现有 OpenAPI；实现前应在独立 quality schema/OpenAPI 中固化并验证。

## 1. 观察基线与架构选择

2026-11-03 核查：主工作区 `../scrm-agent-runtime`，分支 `feature/lesson-one-skill-runtime`，HEAD `09ef3f12`，有未提交课程/Skill/角色改动。评测副本为 `../scrm-agent-runtime-eval`，其 20 题基线早于主工作区 Skill 接入，不能当成当前模型质量。

本设计工作树 `scrm-agent-runtime-quality-design` / `feature/evaluation-trace-design` 只承载设计，基于 `09ef3f12`；不能直接从这里启动并声称包含主工作区的最新运行逻辑。后续实施先捕获并整合最新已确认基线，不直接覆盖任一工作树。

选用 Mastra 原生 Observability、Datasets、Experiments、Scores、Feedback 作为存储与展示基础。SCRM 补充统一执行器、业务证据、冻结版本清单、任务控制及评分规则。首期使用本地 LibSQL 持久化；API/Studio 通过同一质量服务读写，避免两个进程各自产生不一致的账本。若复用同一个文件，须验证该版本并发读写与锁行为；不通过则单进程持有数据库，另一入口经内部 API 访问。

```mermaid
flowchart TB
  UI[Studio 页面 / 原型 API] --> R[统一 SCRM 执行器]
  QC[评测任务控制器] --> W[内部评测 Workflow 适配器]
  W --> R
  R --> AG[两个业务 Agent / 原有路由与预算]
  AG --> TO[只读课程工具 / Skill Workspace]
  R --> OB[原生 Trace + SCRM 业务证据]
  QC --> SC[固定规则 / 模型评分器]
  OB --> DB[(Mastra 存储域与私有版本快照)]
  SC --> DB
  QC --> DB
  DB --> VIEW[Traces / Datasets / Experiments / Review]
```

统一执行器负责请求校验、角色/Prompt、上下文、工具集合、路由、截止时间、步数、重试、输出校验与回复组装。Studio、API、评测只做入口适配，不能各自维护一套 Prompt 或工具预算。

使用内部 Workflow 评测适配器调用同一个执行器：当前原生 Agent 实验直接调用 Agent，不能据此假定包含现有 QA 的校验/组装。评测仍只有两个业务 Agent，Workflow 是执行适配。Workflow 的模型选择由服务端冻结 routeId 解析；不用仅适用于 Agent target 的原生 agentModel 参数。

## 2. 原生复用与扩展边界

| 能力 | 已核对源码 | SCRM 需要补充/验证 |
| --- | --- | --- |
| Trace 持久化 | `observability/mastra/src/exporters/mastra-storage.ts` | 注册 exporter、持久化 store、内容白名单与关闭远程导出 |
| 脱敏处理 | `observability/mastra/src/span_processors/sensitive-data-filter.ts` | URL 访问码、正文敏感内容和推理字段不能只依赖字段名过滤 |
| 数据集/实验 API | `packages/server/src/server/handlers/datasets.ts` | 角色约束、版本快照与受信任务参数；不接受上传内容覆盖运行控制 |
| 逐题执行 | `packages/core/src/datasets/experiment/` | 复用 createExperiment/runExperimentItem/finalize；核验重复请求不会额外执行模型 |
| 比较与复核 | `packages/playground/src/pages/experiments/compare/`、`review-queue/` | 业务评分分项、可比性判定、人工意见与证据缺失状态 |
| 原有课程 Trace | 评测副本 `scrm/runtime/src/trace.ts`、`course-eval-core.ts` | 迁移证据校验；与原生 span 建立关联，不永久维护第二套孤立 Trace 系统 |
| 当前模型/Skill | 主工作区 `src/agent-profiles.ts`、`course-skills.ts` | 获取实际组合 Prompt、6 步预算和 Skill 正文快照 |

原生 startExperimentAsync 提供异步启动，不等于具备本方案的可靠恢复或停止。首期增加轻量持久化任务控制器，使用原生逐题执行/结果存储能力；不引入外部队列平台。此复用路径须先验证幂等与在途重复执行边界，再决定具体调用方式。

界面优先配置/组合现有页面。若新增字段无法通过应用扩展点展示，实施时单列最小的 Studio 组件扩展及相关包验收；本设计不假定所有业务面板无需修改上游包即可完成。

## 3. 逻辑数据与唯一真源

| 对象 | 关键字段与约束 |
| --- | --- |
| Run | runId、agentId、entrypoint、status、primaryTraceId、manifestId、输入/输出摘要；与未来 AI Run 契约对齐 |
| Span / 业务证据 | traceId/spanId/parentId、toolCallId、阶段、状态、时间、已脱敏参数/输出、内容摘要、来源/版本；记录完整性等级 |
| EvalCase | caseId、revision、agentId、input、groundTruth/expectedBehavior、sourceRefs、toolPolicy、requiredScorerIds、reviewStatus、originTraceRef |
| Dataset | 原生 datasetId/version/items 为用例版本真源；按 Agent 分集，不固定题数 |
| Manifest | manifestId、schemaVersion、实际文件/参数摘要及受控快照引用、来源时点、可重放等级 |
| EvalBatch | batchId 直接使用原生 experimentId，不复制一套逐题结果；附 manifestId、计划 case 修订清单、操作者、控制状态及原生状态映射 |
| CaseResult | 原生结果关联 caseRevision、runId、traceId、生成状态与输出摘要；生成正文不可变 |
| ScoreRecord | scoreSetId、resultId、outputDigest、scorerId/version/hash、judgeRoute、状态、分项、判定、证据、用量与评分 Trace |
| HumanReview | reviewId、resultId/outputDigest、actor、结论、原因、证据、时间、supersedes；不回写机器分数 |

任务控制字段只存原生缺少的调度/停止/租约信息，汇总从原生结果计算。界面读取统一聚合接口，不能混用两套“最新分数”。所有 ID 关联均在当前访问范围校验。

批次的 manifest 在启动前写成不可变快照，至少包含：

- Git SHA、未提交源码摘要/构建制品引用、executor/workflow 版本。
- 每个 Agent 的完整组合 Prompt 哈希及私有正文引用；工具名、schema 和业务过滤策略版本。
- Skill 名称、声明版本、实际内容哈希及冻结文件；执行只读取该冻结目录，禁止按 live mtime 偷换。
- 课程快照 revision、同步/观察时间、内容哈希及冻结数据引用。工具读取本批次快照，不仅在结束时比较 live revision。
- 数据集与用例版本、事实依据、评分器代码/Prompt/模型/参数及其快照。
- 实际生成路由、账户来源、平台返回 modelId、temperature、thinking、Token/步数/截止、fallback/retry、环境与执行模式。

哈希只能验证一致性，不能代替可取得的快照。被选的历史版本若只有哈希而无内容，禁止声称可回放；允许导入为“只读历史”。提供方没有稳定权重版本时，记录所报模型与时点，不能保证未来调用相同权重。

冻结的是工具实际可见的课表投影与教学正文。原始资料中的访问凭证不复制到质量库；以受控资料 ID/版本引用，无法冻结且会影响答案的内容须标为不可离线回放。groundTruth 和评分参照只供评分器使用，不注入待测 Agent 的问题或上下文。

## 4. Trace points 与证据策略

业务节点：request.validate → context.prepare → agent.generate（model.request / course.tool → course.http / skill.load/read/search）→ output.validate → reply.assemble。评分在独立的 scorer Trace 中，关联 batch/result，不混入 Agent 生成延迟。

- 所有入口均赋 runId；沿用未来 AI 接口的 traceId 关联设计，不把完整 Trace 暴露给学员接口。
- 工具 execute、实际 HTTP 返回及后续模型接收到的结果，用 toolCallId、来源版本和规范化摘要关联；不记录认证头或完整访问 URL。
- 原生 span 未能提供后续模型输入证据时，在传输适配边界记录已脱敏消息的结果摘要。缺观测点显示 evidenceIncomplete；不能推断“已传入”。
- Skill 记录请求的技能/相对资源、加载状态和冻结内容版本。没有加载证据时不能以最终回答正确推断已加载。
- 输入输出只保留任务所需的脱敏正文；隐藏推理、密钥、访问码和签名 URL 在写入缓冲/导出之前删除。未知字段按白名单处理，字段脱敏失败则丢弃该字段并记录 captureError。
- 耗时用单调时钟，墙钟只用于跨事件定位；duration/self/区间并集避免重复累计。Token 区分生成与评分，缓存用量单列，缺失值为 null。

记录写入失败：日常问答不因遥测故障自动重新生成，返回可观测性降级；评测项因缺必要证据记为无法评分并暂停新调度，保留已返回答复。禁止报告“Trace 完整”。首期合成流量全量留存，生产采样与真实正文策略另行设计。

## 5. 任务状态、停止与幂等

控制状态：queued → running → completed / completed_with_errors；可转 stop_requested → stopped，依赖异常转 failed，进程失联转 interrupted。生成与评分可按题交错，页面单独显示两个计数。原生 experiment 状态与应用控制状态做显式映射，不假定原生支持同名状态。

逐题生成状态：pending / running / succeeded / failed / interrupted / skipped；逐项评分状态：pending / running / scored / not_scorable / failed / skipped。判定 pass/fail/undetermined 与执行状态分开。

聚合优先级：已证实的必需规则失败显示 fail；尚无失败但存在必需项未完成/无法评分时为 undetermined；仅所有适用必需项完成且通过时为 pass。S 只统计全部必需评分已完成的题，P 只统计其中通过的题。人工纠正独立保存，不偷偷改变原自动指标。

1. 创建操作按 actor+操作+Idempotency-Key 保存请求摘要；相同载荷返回原批次，不同载荷 409。
2. 调度使用持久化单 worker 租约与 case attempt 记录；发起网络前先记录“开始”，完成后原子关联输出与结果。
3. 不将 runExperimentItem 的结果 upsert 等同于模型 exactly-once。响应丢失或进程退出时先核查持久化结果；仍无法确定则标记 interrupted，不盲目重发。显式新生成进入新批次。
4. 停止同时阻止下一题启动并传递 AbortSignal；只有在途节点结束/失败/确认取消后才结束控制状态。在途结果可能晚到，按同一 attempt 关联保存，不覆盖较新结果。
5. 进程重启不静默续跑付费请求；旧租约到期后显示 interrupted。已完成题保留；用户选择补评分或创建仅包含未完成题的关联批次。
6. 评分失败只补评分，使用新的 scoreSetId 与相同 outputDigest；不重新请求业务 Agent。重复点击相同补评分操作保持幂等。

## 6. 管理接口草案

优先调用原生 dataset/experiment/trace API；应用增加 `/internal/quality/v1` 的聚合与受控写入口。这里是设计语义，不是已发布协议。

| 操作 | 提议接口 | 主要约束 |
| --- | --- | --- |
| 预检/冻结配置 | POST /batch-previews | 返回 snapshotToken、版本清单、调用上限、缺项；无模型调用 |
| 发起批次 | POST /batches | 提交 snapshotToken/name；服务端校验过期和版本，202 返回 batchId/status，要求幂等键 |
| 列表/详情 | GET /batches、GET /batches/:id | 游标分页、筛选、真实进度及结果链接 |
| 停止 | POST /batches/:id/stop | 幂等，返回 stop_requested 或已有终态 |
| 补评分 | POST /results/:id/scoring-passes | outputDigest、允许的评分器版本、幂等键；不得混入新生成 |
| 比较 | GET /comparisons?baselineId=&candidateId= | 可比性、匹配题、分项变化、排除原因与分母 |
| Trace 转用例草稿 | POST /case-drafts/from-run | 当前授权 runId、目标数据集；仅导入允许字段，保存前脱敏预览 |
| 保存复核 | POST /results/:id/reviews | verdict/reason/evidenceRefs/expectedReviewRevision；并发冲突 409 |

错误沿用现有语义：400 格式，401 登录，403 操作禁止，404 不可见，409 版本/幂等冲突，422 版本不可回放或缺事实，429 容量，503 依赖/存储异常。响应不透出 provider 原始错误、令牌或私有路径。读取分页返回 items/nextCursor，时间为 ISO8601，时长 ms，Token 非负数或 null。

上传的数据集只能传业务输入和预期，不可覆盖身份、route、target、工具策略或任意 requestContext。Workflow 按 batchId 查受信 manifest，逐题输入需匹配已冻结 caseRevision。原生直接启动入口也须经过等价校验，不能用通用 Studio 功能绕过此执行约束。

本机阶段保持 loopback 与现有 Origin 约束；操作者记为本机用户，明确尚无企业身份认证。共享给多人前接可信身份与权限：查看/运行/编辑/复核/管理分别授权，服务端对 Dataset/Trace/结果/复核逐次校验。评分与 Trace 的所有权留在 Runtime；Java 只提供后续可信业务事实与权限。

## 7. 存储、历史与错误归因

数据与快照放仓库外 `~/.local/state/scrm-agent-runtime/quality/`，目录 0700、文件与数据库 0600。关闭远程 exporter。Trace 正文不是资料授权源，分享/导出重新做投影脱敏。首期归档，不提供批量物理删除或自动清理；原生删除可能级联 Trace、评分和复核，实现时须限制对应权限/路由，不能只隐藏按钮。

历史 20 题报告可只读导入并保留原 manifest；原有 AI 复核注明 legacy reviewer，不能冒充系统评分器或业务老师判定。历史原始私密目录不整体拷进 Git。发布用例版本不改历史输入、结果或复核。

错误标签按可重叠维度保存：context_missing、tool_missing、tool_args、tool_failed、evidence_missing、skill_missing、fact_unsupported、coverage_missing、state_overclaim、action_overclaim、tone、policy_boundary、generation_timeout、scorer_error、version_drift。每条结论关联证据及判定来源；先修高代价事实/边界和高频错误，再考虑延迟、费用及额外编排。

## 8. 实施前需核验的能力与资料

优先做一个用例的纵向验证：Workflow → 统一执行器 → 原生 Trace → 评分 → 原生结果 → Studio。重点核查自定义 Gateway 与 Skill 的观测、停止传递、评分证据和页面扩展点；不以源码存在推断端到端可用。若不能满足，记录具体缺口后调整最小适配方案。

已查官方资料（2026-11-03）：[Studio](https://mastra.ai/docs/studio/overview)、[Storage](https://mastra.ai/docs/storage)、[Observability](https://mastra.ai/docs/observability/overview)、[Storage exporter](https://mastra.ai/docs/observability/integrations/exporters/mastra-storage)、[Experiments](https://mastra.ai/docs/evals/experiments)。当前锁定源码优先于后续变化的在线示例；模型 override 对 Workflow 的限制已从本地 `experiment/agent-model.ts` 核对。
