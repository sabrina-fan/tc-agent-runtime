# 同宠 SCRM：Java + Mastra Runtime 设计 v0.1

> 历史方案：用户已明确AI接口与编排由Runtime独立定义、Java只提供底层业务能力。当前设计真源转到[两个Agent的独立AI接口v1](../../agent-api/v1/README.md)；本目录保留历史，不再约束AI入口、任务或字段。

日期：2026-11-02，Asia/Shanghai。负责人：本设计与项目创建对话；具体研发人员由团队安排。

当前设计及契约真源位于 `scrm-agent-runtime/scrm/docs/architecture/v0.1/`。原 tongchong 目录中的版本保留为历史快照，后续变更只维护这里。

用户已确认：Java 保留对外接口、多租户与业务能力，Mastra 承接 AI Agent Runtime。本文及配套契约是实施设计；业务尚待迁入，服务、数据库和接口均未据此创建，未做真实模型或业务验收。

## 阅读顺序与唯一真源

| 材料 | 用途 / 权威范围 |
| --- | --- |
| [01-architecture.md](./01-architecture.md) | 目标、部署边界、模块、数据与业务资产归属 |
| [02-lifecycle-security.md](./02-lifecycle-security.md) | 状态、身份、隔离、幂等、取消、恢复和额度规则 |
| [03-api.md](./03-api.md) | 协议语义、时序、错误与兼容策略 |
| [contracts/openapi.json](./contracts/openapi.json) | 内部 HTTP 方法、路径、字段、类型、枚举和错误结构的真源 |
| [04-migration.md](./04-migration.md) | 用户提供业务后的登记、适配、灰度和回滚步骤 |
| [migration/intake-manifest.example.json](./migration/intake-manifest.example.json) | 迁入登记模板，空清单不代表迁移完成 |
| [05-acceptance.md](./05-acceptance.md) | 工程、业务、性能和发布的分阶段验收 |
| kickoff/00-START-HERE.md | 专责工作、启动提示词、修改归属与交接；尚未创建新对话 |
| [Java工作包](./engineering/java.md) / [Runtime工作包](./engineering/runtime.md) | 后端内部按模块独立接手；各自写交接证据 |
| verification/report.json | 本次静态验证范围与结果，不代表服务已实现 |

字段不在 Markdown 中维护第二份 schema；设计语义变更同步修改 OpenAPI 和示例。业务内容及生产配置由 Java 的已发布版本管理。运行代码/适配器由 Runtime 代码版本管理。不存在自动把老师历史回复升级为正式规则的路径。

## 已确认方向与本次设计选择

已确认方向：Java 统一业务入口与业务权限；Mastra 独立执行 AI 任务。

本次 v0.1 设计选择，可在实施证据出现后按版本调整：

1. 前端只接 Java；Java 经内部 HTTP 启动 Runtime。Java 内部跨业务微服务继续 Feign，Node 不冒充 Java Feign 客户端。
2. 外层固定 Workflow，内部有界工具循环；首期一个回复 Agent，职责模块化，暂不引入多 Agent 协商。
3. 首个闭环为老师手动生成候选 → 查看证据 → 人工审核/修改 → 沿用 Java 发送流程。后台预生成后续复用同一执行入口。
4. 异步提交 + Java 后台轮询持久化快照/事件；浏览器刷新或断开不终止任务。不以长 HTTP 连接保存工作状态。
5. Java 业务库沿用现有数据库；Runtime 推荐独立 PostgreSQL 库或独立账号/schema，承载应用任务账本与 Mastra 存储。目标环境与版本适配尚未验证，不预设现有 MySQL 可直接替代 Mastra 存储。
6. 首期不迁移全部历史聊天、不让模型执行业务写操作、不重新建立一套订单/权益数据库。业务写入由 Java 的确定性流程完成。

## 最小闭环

输入：经过身份/租户/老师归属验证的会话、触发消息、课程身份、知识/策略发布版本和总截止时间。

输出：有序候选消息、所覆盖的问题、证据、未覆盖/需追问事项、转人工原因、模型/Skill/知识版本和用量。候选保存在 Java，供老师审核；Mastra 执行完成不代表发送或事项解决。

完成设计的标准：两端能依同一契约独立开发；迁入清单、权限和失败恢复均有可操作约定。本轮静态验证只检查文档、OpenAPI、样例与交接一致性。实际实现、真实模型、迁移、部署、业务验收分别登记。

## 现有依据与边界

- 当前项目根目录：`<workspaces>/scrm-agent-runtime`，已克隆官方 `mastra-ai/mastra`，分支 main，基线 `63c544741ddd62f7a43da74a462698da568d4497`，depth=1。新增自有材料在 scrm/，未修改框架包、依赖或 workspace 配置。
- Java 历史参考项目仍在相邻 tongchong；本设计形成时使用原 `tc-cloud/main@49f0dd4dc` 和独立审查树 `edb66ab61`。admin 已有其他任务改动，本任务未触碰；这些是历史参考，不代表迁入实施版本。
- 纯推理 DTO、只读学员接口及发送前复核可以适配；首项 Java 能力确定后，重新核对实际路径、分支/SHA和线上边界。
- 参考：[10-29目标架构](../../../../../tongchong/docs/plans/2026-10-29-scrm-teacher-twin-architecture-v0.1.md)、[六类业务资产](../../../../../tongchong/docs/plans/2026-10-30-teacher-twin-week1-business-assets-spec-v0.2.md)、[源码核查](../../../../../tongchong/docs/reviews/2026-10-29-teacher-twin-quality-plan-review.md)、[连续消息研究](../../../../../tongchong/docs/research/2026-10-30-multi-message-multi-issue-replies/README.md)。
- 此设计取代 [10-17集成提案](../../../../../tongchong/docs/reviews/2026-10-17-mastra-java-integration-proposal.md) 中前端经 Node BFF 接入的建议；旧文档保留为历史，不再作为本次接口入口依据。三层业务架构和业务资产分类继续沿用。

## 外部框架依据

以下页面于 2026-11-02查阅；实现必须锁定实际包版本和 pnpm lockfile，再验证具体 API，不依赖随主分支变化的方法签名。

- [Mastra Server](https://mastra.ai/docs/server/overview)：独立 HTTP 服务能力，供 Java 接入。
- [Workflows](https://mastra.ai/docs/workflows/overview)：固定外层流程与 Agent 组合；恢复行为要按实际执行引擎验证。
- [Request Context](https://mastra.ai/docs/server/request-context)：传递请求范围和服务端资源归属；不能替代业务数据授权。
- [Storage](https://mastra.ai/docs/storage)：运行数据的持久化能力；不等于已经具备应用任务投递、幂等及配额控制。
- [Auth](https://mastra.ai/docs/auth/overview)：API/Studio 的认证需显式配置，不能将未配置的默认开发入口直接发布。

## 接续

先读本页和 [迁入清单](./04-migration.md)。用户迁入业务后，登记源路径、版本、发布状态与映射，再分配实际代码工作树。现有 Milvus/API key 搁置事项不因本设计自动恢复；模型路由接入时按当前 `ai-relay` 规则核验，不搬运全局凭据。生产发布、外发消息、真实数据变更按相应授权执行。
