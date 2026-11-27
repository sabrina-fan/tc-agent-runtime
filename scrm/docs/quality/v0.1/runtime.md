# 批量评测与 Trace：首个可运行闭环

Studio 批量评测用于查看逐题回复、评分、Trace 和人工复核。业务评分标准待老师校准。

## 使用

完成 [Runtime 安装与构建](../../../runtime/README.md#安装与启动) 后，从仓库根目录执行：

```bash
pnpm --dir scrm/runtime studio
```

打开 [批量评测](http://127.0.0.1:12083/quality)。此命令同时启动 Studio 12083 与 QA/课程 API 12082，均仅监听 `127.0.0.1`。不要同时启动另一个 `dev`/Studio 进程写同一 DuckDB；本地多个工作树共享端口和数据目录，启动或停止前用 `lsof -nP -iTCP:12082 -iTCP:12083 -sTCP:LISTEN` 核对归属。

1. 选择老师数字分身或老师助手、模型及批次名称，点击“开始批量评测”。可选原课程回归（每角色10题）与第一课专项（分身28/助手12，共40场景、8个三轮辅导、56轮）。可选择全部、多轮或边界范围，并预览具体题目与标准；执行冻结所选Dataset当前版本。
2. 进入批次查看进度；已完成题逐条保留。执行中可以停止，停止会中断当前调用并禁止调度下一题。
3. 点击“回复与 Trace”查看逐轮实际对话、各轮标准、五维与逐项判定、严重错误、生成/评分Trace和用量。每轮先保存，再携带实际前轮答复继续；中断保留部分结果。
4. 分别打开生成与评分的原生 Trace。生成 Trace 的 Scores 关联工具证据与内容评分；运行成功不等于内容通过。
5. 填写原因，保存“确认判定 / 记录修正意见 / 信息不足”。机器原判与复核历史分别保留。复核主体目前是本机操作者，不代表企业身份认证或老师验收。

## 自定义原生 Dataset 契约（answer-only v1）

- 原生 Dataset 页面导入 JSON 后，质量页读取 `GET /internal/quality/v1/datasets` 列表和 `GET /internal/quality/v1/datasets/:id/cases?agentId=...` 预览；列表分页读取全部，不将前 100 条当全集。预置 suite 与历史批次接口保持兼容。
- 创建批次保留 `agentId`、`routeId`、`name`，自定义分支传 `dataset: { id, expectedVersion, fingerprint, itemIds }`；不得同时传 `suiteId` / `caseIds`。所有请求对象拒绝未知字段。`itemIds` 必填、唯一、按用户选题顺序执行，1–100 项，使用原生 item ID 而非不可信 externalId；幂等键与原有同 payload 复用、异 payload 409 规则一致。
- 预览仅投影原生 item ID、externalId、问题、是否存在 groundTruth；不投影任意 metadata、私聊、groundTruth 正文或原文中的角色。input 接受非空 string 或含非空 string `question` 的 object，其余显式拒绝，绝不转成 `[object Object]`。原始 input 额外字段不进入执行上下文。预览告知空数据、重复 externalId、无标准答案及不兼容输入。
- fingerprint 对指定角色、Dataset ID/版本和有序题目投影作 SHA-256；开始前重新读取版本及全部题目并校验，变化返回 409 `DATASET_PREVIEW_STALE`，要求重新预览。批次原子持久化选题顺序、原生 item ID、externalId 和问题输入快照及摘要，后续执行只读冻结快照，不重新读取问题原文。
- 自定义批次统一 `evaluationMode: answer-only`：无标准答案不调用 judge、不生成内容分数或工具伪分；存在 groundTruth 也不默认兼容历史 rubric，本轮仍仅生成回复并明确提示尚未配置匹配评分协议。角色仅由请求指定，回答统一四源 core。manifest 标记无评分模型；`scored` / `passed` 保持 0，不将未评分显示为不通过。
- 自定义批次全量生成成功即可 completed；逐题失败为 completed_with_errors；停止保留已完成/部分结果，当前调用取消并不再调度；重启活动批次 interrupted，不自动重发模型；错误状态沿用现有 failed/错误码。用量仅显示实际生成 usage，评分 usage 不存在，不虚构费用。
- 保留 localhost、同源、JSON、确认头、批次 UUID、幂等及费用确认边界。当前仅临时匿名本机开发，不新增企业权限或公共访问；不得用该入口执行未授权真实题集、模型或业务库。

## 学员周评测题集

经授权的题集可放在仓库外目录，用 `SCRM_WEEKLY_DATASET_DIR` 指向该目录后启动 Studio。第 0 周和第 1 周分别读取 `week-0.json`、`week-1.json`，每个文件是 JSON 数组。条目包含 `input`、`groundTruth.expected`、`groundTruth.criticalError`，以及 `metadata.caseId`（如 `W0-01`）、`metadata.week` 和 `metadata.reviewStatus`（`教学草案` 或 `业务待确认`）。已有的 Studio Dataset 优先使用。只有配置了对应数据的周次才在批量页出现。

## 执行与存储

- 复用当前 QA 执行器、Prompt、课程工具与只读 Skill Workspace；生成每轮最多6步、512输出Token、60秒。模型 SDK 重试0，无自动备用。评分是独立无工具 Agent，每个完整场景一次请求；原回归最多1024、第一课最多3072输出Token，30秒。第一课评分器v2只引用实际答复片段编号，系统校验轮次并取回原文。
- 使用原生 Datasets / caller-driven Experiments 保存逐题结果，不使用绕过当前 QA 限制的通用原生 Agent target。
- 批次固定实际 Prompt、Skill、课程脱敏快照、Dataset 版本、生成/评分模型、评分提示词与执行器摘要。私密路由配置不返回页面。
- 工具证据检查与内容评分分开；内容评分五维各0–2分。自动通过要求工具证据通过、事实/覆盖/边界各2分、可用性/语气至少1分且无硬失败。未生成、评分失败、证据无效或尚未评分都不算通过。
- 先保存生成，再执行评分。重复提交通过幂等键复用同一批次；同一时间一个评测批次。重启将未完成批次标记为中断，不自动重发模型。
- 默认私密目录为 `~/.local/state/scrm-agent-runtime/quality`，可用 `SCRM_QUALITY_DIR` 指定隔离目录。LibSQL 保存 Dataset/Experiment/评分记录，DuckDB 保存原生观测 Span/Score/Feedback，批次控制与快照在同一私密目录。目录0700，数据库与应用记录0600。
- 当前框架版本 LibSQL 的观测适配器缺少 Score/Feedback 接口，因此使用框架原生 CompositeStore 与 DuckDB 观测域。首次自动迁移原 Span，保留原 LibSQL，写迁移标记。原生 Studio 的旧评分接口另将同一评分记录绑定到生成根 Span；不重新评分。
- Trace、页面结果和引用投影隐藏资料URL/访问码、凭证和模型 reasoning 内容；通过 `studio:langfuse` 启动时可导出到本机 Langfuse。普通 QA/Studio 也记录原生 Trace，不自动调用内容评分模型。Studio 对话 Memory 仍是进程内临时记忆。

## 实现与验证入口

- [第一课当前设计与评分](../lesson-one.v2.md)、[40题完整题册](../../../evaluation/lesson-one/v2/cases.md)。首轮数据集v1/评分器v1及v2的原始结果均保留，当前种子数据集为lesson-one-eval.v2。业务标准尚待老师校准。
- 共享应用 DTO：`scrm/runtime/src/quality-contract.ts`。
- 本机服务：`quality-api.ts`、`quality-service.ts`、`quality-storage.ts`、`studio-server.ts`。
- 前端：`packages/playground/src/pages/scrm-quality/`，沿用 Studio 设计变量与组件，仅补导航、页面路由及权限映射。
- 应用接口：`GET /internal/quality/v1/overview`、`GET /internal/quality/v1/suites/:suiteId/cases?agentId=...`、`GET /internal/quality/v1/batches/:id`；POST `batches`、`batches/:id/stop`、`batches/:id/reviews`。写操作要求同源 JSON、`X-SCRM-Quality: 1`；发起批次需 `Idempotency-Key`。
- 本机边界：禁跨域；原生删除入口及绕过本应用的 SCRM Dataset 实验启动已禁用。没有生产身份与多租户鉴权，不能作为公网服务发布。

验证命令：

```bash
pnpm --dir scrm/runtime typecheck
pnpm --dir scrm/runtime test
pnpm --filter @internal/playground typecheck
pnpm --filter @internal/playground exec vitest run src/pages/scrm-quality/__tests__/quality-page.msw.test.tsx
```

## 后续范围

本轮完成用户要求的两个 Agent 评测入口、结果、Trace 与本机复核闭环。完整设计中的 Trace 转业务审核用例、选择性补评分、评分器校准流程、SCRM专用版本可比性与对比视图、生产身份/权限仍未实现；原生页面存在对应基础能力，不代表这些业务接入已完成。下一步先由业务老师校准标准和争议题，再用新评分器版本创建新批次，保留当前原始记录。
