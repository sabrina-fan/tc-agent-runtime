# 同宠 Agent Runtime 项目现状

## 学员带货助手联网演示（2026-12-09，本地源码）

- 沿用配置型 `commerce-seller`，定位为明确自称 AI 的学员带货学习助手，覆盖抖音/小红书规则答疑、初步选品与文案草稿。不读取旧版韩宇资料或知识库；配置启用方舟模型内置联网搜索，优先核对官方来源，搜索失效时不伪造事实和引用。
- 本地 Studio 演示需在私密环境配置 `ARK_API_KEY` 和方舟 Plan 地址，默认不需要独立搜索密钥。模型自行决定是否搜索；来源以本轮结构化引用为准。已准备[演示题单](./scrm/runtime/docs/commerce-agent-demo.md)。尚未接入业务 API、商品后台或真实销量/库存/佣金，也未部署或验收真实模型业务质量。
- Runtime 类型检查与 22 项配置/联网定向测试通过，真实 HTTP 回环模拟覆盖方舟联网开关、流式与非流式、多轮、引用和搜索次数透传。方舟原生接口曾单独实测可联网，配置型 Agent 的真实端到端调用尚未验收。完整 Runtime 回归在本机仍有既存课程/质量/历史检索和 OTEL 相关失败；尚未证明这些失败均可在干净基线上复现。
- 已加入 `opc-coach/prompts/coach.md` 的带货教练流程，形成 `commerce-seller.v0.3.md`；运行时适配明确 AI 身份，并屏蔽当前未接入的工作台商品推送、素材、后台和发布动作。

## 学员单轮图文回放契约（11-20，本地已验证）

- 11-21 学员回复 Runtime、提示词与单轮接口契约的代码交接分支为公司 GitLab 的 [feature/teacher-tool-loop](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/tree/feature/teacher-tool-loop)。老师回放查看器使用独立发布包。

- 11-20 批次 `structured-full-replay-zptll30i` 已按无 OCR 原图、完整历史及开发库四源快照跑完 10 群 1,657 轮。最终普通完成 1,418 轮，禁词 226 轮，结构化失败 13 轮。对全部最终出参实测接入适配器，226 轮禁词均进入老师审核，发送函数调用为零。207 轮有草稿，19 轮为无需接话或需人工。正式企微接入待联调。长期记忆仅作观察。
- 已核对查看器全部轮次、4,127 次最终模型请求的历史和本轮顺序，以及开发 Langfuse 的 1,657 条最终 trace、14,455 个观测和 3,314 项工程评分。有效轮耗时中位 10.25 秒，P95 28.06 秒。921 项工程回归通过，业务回复待老师验收。[全量报告与分群入口](</Users/siyudeng/.local/state/scrm-training-data/learner-lifecycle-2026-11-12/private/structured-full-replay-zptll30i/回放结果.md>)

- 11-20 学员草稿统一从 `reply.messages` 读取。普通草稿由 Runtime 标为 `status=completed`，命中违禁词为 `status=prohibited_word`，两者均返回 HTTP 200。老师审核使用同一份草稿，模型的 reply.outcome 保留原业务决定。OpenAPI、类型检查、235 项相关回归通过，含正文、理由、自检及多处命中的 HTTP 验证。上一次两道原题按旧出参回放，工具决策单次上限 3,000，开发 Langfuse 已读回两条 trace。[此前两轮回放](http://127.0.0.1:12091/comparisons/structured-turn-policy-3000-gnxtbc16/)
- 11-20 定向复核上述新契约的两条失败原题。第 3 轮复现 422，确认本次学员文案命中“养号”（reply-term-48），原 trace 未保存规则 ID。第 10 轮原请求第二步决策输入 66,690、输出 1,400 tokens，触及本地单次输出预算。相同输入复测该步输出 1,387，最终返回 clarification，仍有未经验证的支付相关建议。已补齐本地回放错误出参，区分请求被拒、运行失败、业务处理完成，公开失败阶段、原因、重试提示和可定位的规则信息。类型检查、235 项相关回归及 3 类 OpenAPI 响应样例通过。因本次实时观测导出入口配置有误，已依据本地记录补录 2 条 Langfuse 观测摘要，核对了 6 次模型调用用量及评测结果。[错误契约](./scrm/docs/agent-api/v1/01-teacher-twin.md#3-1-学员单轮回放) · [复测记录](</Users/siyudeng/.local/state/scrm-training-data/learner-lifecycle-2026-11-12/private/structured-turn-failure-audit-pbszrli5/backfill-readback.json>)
- 11-20 用新接口定向回放 10 名真实学员各 1 轮，无 OCR，每轮带 258–649 条历史。25 次模型请求均核对了历史条数与当轮消息顺序。8 轮正常返回（6 次答复、1 次部分答复、1 次无需答复），2 轮失败（策略拦截、工具决策输出截断各 1 次）。整轮耗时中位数 14.6 秒。逐轮核对评为 3 轮核心可用、5 轮需改，尚待老师验收。开发 Langfuse 已读回 10 条 trace 和 30 项评分。[逐轮回复和评语](http://127.0.0.1:12091/comparisons/structured-turn-ten-nb2hyhf_/)
- 已按上述批次复测指代、截图状态、资料链接与出参。原十题第 3 轮返回禁词草稿，第 10 轮返回一条追问。长期记忆建议的业务正确性按用户决定留待后续专门评估。

- `feature/teacher-tool-loop` 已实现同步 `POST /api/ai/v1/replay-runs`。核心和 HTTP 都接收有序 history 与 question.messages，支持本轮原图、按发送人和引用回看历史媒体。输出有五种处理结果、自然语言 reason、selfCheck、longTermMemory，空消息按 outcome 校验。接口生成草稿，长期记忆建议供后续 Agent 消费。[协议与示例](./scrm/docs/agent-api/v1/01-teacher-twin.md#3-1-学员单轮回放) · [模型提示词](./scrm/runtime/prompts/learner-replay.v1.md)
- Runtime 类型检查、隔离 PostgreSQL 回归 917 项通过，OpenAPI 示例及错误样例验证通过。用开发库和百炼 qwen3.8-max 完成 5 次合成问题真实回放，覆盖 4 个场景，包含一次提示词调整后复测。Langfuse 读回 5 条 trace、48 个观测及处理结果评分。测试时发现一次从设备自述过度推断课程兼容性，提示词已补充依据要求，复测未再作兼容性保证。旧十人回放仍是旧协议结果。[核验摘要](</Users/siyudeng/.local/state/scrm-agent-runtime/learner-turn-contract-jpk6lhdj/trace-verification.json>)

## 3-1 十名学员全生命周期回放（11-20，已跑完，业务质量待验收）

- 11-20 去 OCR 定向对照已验证。十人各取三轮，保留 238–671 条真实历史。与同一时点旧草稿逐轮对照，18 轮主要建议一致，11 轮有实质差异，1 轮两版均截断。追问历史图的 10 轮实际回看原图从 6 轮增至 10 轮。29 对成功回复的首次请求输入中位数由 59,857 降至 50,456 tokens，整轮耗时中位数由 13.21 秒变为 13.42 秒。开发 Langfuse 已读回 30 条 trace 和 99 项新增对照评分。老师业务验收待进行。[30 轮并排查看](http://127.0.0.1:12091/comparisons/no-ocr-30-fBvMheVD/)
- 在本工作树 `feature/teacher-tool-loop` 已去除统一学员回复历史的六条限制，历史多媒体可追溯，当前图片和视频原件直接随模型请求传入。四源工具优先在首次决策并行查询有关来源，并可根据结果再查。Runtime 类型检查和 915 项回归通过。
- 十个群、4,896 条消息、1,657 个回复时点按原始时间顺序构造。只读连接公司开发 PostgreSQL `scrm_rag`，已核实生效快照 `4955b0cc…` 含 20,225 个切片。模型 `qwen3.8-max`。实际个人权益未接入。
- 本次已完成的回放使用原图和预提取 OCR。按当时测试集与请求构造复核，1,625 轮在当轮或历史中含 OCR。后续输入已清除图片 OCR，原批次结果仍按当时条件解释。
- 最终 1,637 轮有效返回，20 轮失败。1,657 轮已逐条核对查看器，开发 Langfuse 数据集、最终 trace 及工程评分均已读回。最长 675 条历史，4,101 次最终请求的历史条数全部吻合。首轮并查至少两个不同知识库 546 轮；有效轮总体耗时中位数 8.77 秒，P95 19.16 秒。
- [十人分组与失败明细](</Users/siyudeng/.local/state/scrm-training-data/learner-lifecycle-2026-11-12/private/teacher-loop-10-20261120.pW9ImZmO/回放结果.md>) · [学员 01 回放](http://127.0.0.1:12091/?conversation=3-1-1b1f1c686ae9&hasAI=1&view=ai)。264 个独立的简短确认均生成了回复草稿，老师可据实复核是否需要接话。实际个人权益和正式环境部署待联调。

## 四源与权益工具循环（11-20，本地实现与工程验证通过）

- 独立工作树 `tc-agent-runtime-teacher-tool-loop`，分支 `feature/teacher-tool-loop`，基于公司 GitLab `main@fd3bd5da`。统一回复服务默认用原生函数调用，根据每轮工具结果继续取数。单次选源仍可由宿主显式指定用于对照。[调用契约](./scrm/runtime/README.md#四源回复的工具循环)
- 四源支持同一源多次查询及 `topK`（默认 10，范围 1–20）。每轮最多四次决策和八个工具请求，重复调用及预算耗尽均有明确停止反馈。套餐标准目录已接通。本人权益列表和详情复用本轮可信身份，绑定接口和失效复验已实现；真实 Java 权益适配器待联调。
- 工程验证采用临时 PostgreSQL 17 与 pgvector，Runtime 类型检查通过，914 项回归通过、零跳过。百炼 `qwen3.8-max` 使用合成语料及合成个人权益实测。原生工具消息版中，复合流量问题连续两轮查业务 QA 后主动结束；本人权益先列出项目，再读详情，正确返回剩余 2 次和合成到期日。
- 本机实验与全量测试证据位于 `~/.local/state/scrm-agent-runtime/teacher-tool-loop-20261120/`。Langfuse 本机入口未连通，公司测试 API 代理对本机项目凭据返回 401；模型用量、Trace、工程评分及结果已在本地保存，待原项目入口恢复后按 traceId 补录。业务质量及部署待验收。
- 11-20 真实知识库快照对照（本地 ca5132c8，20,225 个切片，每组一题）：模型选工具请求均含四源。索要小红书买手权限教程时查一次操作指南、引用目标、回填正确原始链接，但正文否认有链接。仅滤去该条后自主补查一次，承认未找到，仍附了 4 条非目标链接且有重复。两组草稿均待修复答复与附链一致性；Langfuse 未回读。[对照结果](</Users/siyudeng/.local/state/scrm-agent-runtime/kb-selection-check-20261120/对照结果.md>)
- 11-20 同模型双路径本地评测，4 场景各 3 对，加 6 次串行复测。教程存在时单次选源/Loop 的中位耗时为 8.3/9.4 秒，目标缺失时为 9.6/11.5 秒，均需修正正文与链接。合成本人权益 Loop 3/3 答对，中位 7.7 秒。抖音复合题两路径在第一组各 2/3 检索取消；刷新统计后串行 Loop 2/2 出稿，单次选源 1/2 出稿，另一条生成结构校验失败。初测和复测条件不同。业务验收及线上延迟待测。[评测结果](</Users/siyudeng/.local/state/scrm-agent-runtime/reply-quality-latency-20261120.RZ8ubr/评测结果.md>)
- 下一步：对接 Java 本人权益列表和详情，核对归属、生效状态、单位及有效期；用教师复核的多意图样本评估补查收益、成本和停止条件。

## 学员答疑 Agent Loop（11-13，工程验证通过）

- 学员答疑 v0.9 接入本地 QA HTTP 和 CLI。一次生成回复草稿、自检与记忆候选，Runtime 校验本轮来源，缺依据时进入老师复核。候选暂由调用方处理。
- [GitLab MR !4](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/merge_requests/4) 已合入 `main@3aa49159`。冻结安装、Runtime 类型检查和 42 项回归通过。
- 从公司发布基线 `620b0fb1` 集成。现有公司中台、Studio 聊天、批量评测各自沿用原入口。历史真实模型复测只覆盖定向场景，待老师验收。

## 学员生命周期（11-13，隔离回放验证通过）

- [GitLab MR !5](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/merge_requests/5)，已合入 `main@3d845a4e`。生命周期事件、学员状态、模拟投递与任务回执在隔离 SQLite 账本执行。包含本地 Next.js 评测台和课程时间专项。64 项 Runtime 回归、类型检查和评测台生产构建通过，覆盖身份隔离、重试幂等、记忆撤回及任务回执。
- [生命周期运行说明](./scrm/docs/learner-lifecycle.v0.1.md) · [评测台](./scrm/lifecycle-console/README.md)。仿真继续使用原版回放提示词。新版答疑接入生命周期和 Java 正式身份与权益联调属于后续验收。

## 公司上下文（11-13，工程验证通过）

- 两个 Agent 共用 `company-context.v0.1`，限定历史荣誉、过期授权和规模数字的用法。[GitLab MR !6](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/merge_requests/6) 已同步四源 RAG 主干，类型检查和 570 项联合回归通过，待老师核对公司事实表述。

## 公司发布源码补齐（11-13，原生 amd64 构建与冒烟通过，已合并）

- 公司 GitLab 基线 `5bec609e`，集成分支 `feature/scrm-release-baseline`。纳入已部署的 `e42bf43c` 镜像源码、`1e28376b` 发布归档和 `c29ab737` Studio 入口，以及工作台、2-1 话术匹配与回环历史服务。公司容器版本与历史服务四个源码文件已只读核对。
- [中台与 Studio 镜像](./scrm/deploy/studio/README.md#构建镜像) · [工作台、话术应用与历史服务](./scrm/deploy/workbench/README.md)。候选源码 `fb3c024a` 已从干净 checkout 完成冻结安装、Runtime 类型检查与 38 项回归、Studio 和话术应用构建。隔离 HTTP 检查覆盖中台鉴权、三个 Agent 注册、检索和原会话定位，使用合成会话和固定向量。工作台四个生成文件与服务器哈希一致。
- [GitLab MR !2](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/merge_requests/2) 已合入 `main@620b0fb1`。公司原生 amd64 从 MR 快照 `e3816f2c` 构建两张镜像，使用合成索引核对非 root、鉴权、2-1 检索、Studio 静态资源与三个 Agent。构建依赖超时后使用缓存重试成功。

## 四源 RAG 集成（11-13，验证通过，待评审）

- `feature/scrm-four-source-rag` 从 `main@620b0fb1` 合入 `d7d64182`。中台鉴权及历史服务保持既有路径。显式开启 `SCRM_FOUR_SOURCE_RAG=1` 后，本地 Studio 和评测使用四源工作流与知识库。本地 QA 的学员答疑循环与生命周期回放保留各自入口。
- 冻结依赖安装、Runtime 与 Studio 类型检查和 Studio 构建通过。联合学员答疑和生命周期后，570 项 Runtime 测试通过，包含真实隔离 PostgreSQL/pgvector 的快照、业务线隔离与检索。138 项前端回归通过。隔离 Studio 验证开关两种状态、两位本地 Agent 以及四源工作流和索引状态。
- [GitLab MR !3](http://192.0.2.1:8080/ai-app/tc-agent-runtime/-/merge_requests/3) 已合入 `main@ad1a81a3`。合并后单独推进公司 2-1 向量迁移，保留接口、知识版本和历史引用，验证并行检索及回滚后再切换。

## Mastra Studio 公司试聊（11-11，域名源站已部署 / 公网被拦截）

- 基于中台已部署提交 `02fa6f2a865b`，独立分支 `feature/ai-platform-studio`。Studio 包含两个老师 Agent 和 2-1 问答，复用现有平台接口。
- 公司独立容器 `scrm-ai-platform-studio` 运行镜像 `local/scrm-ai-platform-studio:2f01eb35b3cc`，监听公司机 `127.0.0.1:12083`，通过后端服务 Token 调用 `127.0.0.1:12082` 的中台 API。本机 SSH 试聊入口 `http://127.0.0.1:12111/agents`，命令见[公司 Studio 交接](./scrm/deploy/studio/README.md)。
- 本机与公司机各 3 项浏览器文本试聊通过。两个老师 Agent 及 2-1 都显示真实答复，2-1 含历史案例引用。Langfuse 已读回 6 条 Trace、16 个观测和 6 个分数，证据在 `~/.local/state/scrm-agent-runtime/platform-studio-2026-11-11/`。Studio 采样内存 321.6 MiB，两个容器重启计数均为 0。
- 用户改用 `ai.tctazhuyi.cn`，A 记录已指向公司机。TrustAsia 证书覆盖该域名，私钥匹配、链可信，2027-02-09 11:59:59（北京时间）到期。已接入实际 443 容器 `hr-nginx` 和 80 容器 `creator-agent-http`，通过独立 Unix socket 接到 Studio；两处 Nginx 配置校验后平滑重载。
- 源站以正式域名验证 HTTP 301、HTTPS 证书指纹、匿名 401、登录 200 以及预留路径 404。源站 HTTPS 浏览器真实试聊三 Agent 通过，2-1 的 3 个片段引用均与同次检索结果一致。初轮 UI 断言只接受无前缀片段号，后以同次记录复核。Langfuse 3 条 Trace、8 个观测、3 个分数已读回。
- 公网 HTTP 仍 302 跳到腾讯云 DNSPod 拦截页，HTTPS 在握手阶段被重置。下一步由运维在腾讯云控制台确认域名备案或接入状态及实际阻断原因，解除后复测公网。暂可用已验证的 SSH 试聊入口。[域名配置和回滚](./scrm/deploy/studio/README.md)。

## AI 中台首批发布（11-11，实施中）

- 基线 `5bec609e`，分支 `feature/ai-platform-first-release`。范围为 2-1 检索和三个 Agent 的鉴权同步 API。设计见 [首批方案](./scrm/docs/ai-platform-first-release.v0.1.md)。
- 11-11 本地：实现两个同步路径（四个操作）、固定 Token 与路由权限，独立服务监听 `127.0.0.1:12108`。36 项工程回归、类型及 Lint 通过，真实百炼四个入口及 2-1 证据不足回退均通过本机冒烟。
- 2-1 测试服务包含 3,025 条，知识版本 `2-1-e4b919d7c55b6aff`。已替换匹配到已知昵称的 57 个片段并重新建索引。数据和密钥存放在仓库外。
- 公司服务器 SSH 已验证，Linux x86_64 有 Docker。直接 SSH 发布隔离测试实例进行中。历史搜索页面及其部署由独立任务推进。

- 版本日期为 2026-11-06。公司仓库初始版本取自当日运行的 `feature/weekly-learner-evaluation` 工作树，Mastra 源码基于上游 `63c544741ddd62f7a43da74a462698da568d4497`。
- 运行范围包括学员答疑助手、老师工作助手、本地课程快照与标准权益工具、图片输入、Studio 批量评测及 Langfuse Trace 接入。
- 公司仓库包含课程 Skill 和合成回归题。真实学员周题集通过私密目录或现有 Studio Dataset 接入，运行库、Trace、评测结果和凭据存放在运行环境。
- 本机入口为 QA `127.0.0.1:12082`、Studio `127.0.0.1:12083`。安装、启动与环境变量见 [Runtime 说明](./scrm/runtime/README.md)。Langfuse 本机部署配置位于公司仓库 `ai-app/tc-langfuse`。
- 已有 SCRM Java API 接口契约草案。实际学员状态、租户权限与发送仍待联调，业务评测标准待老师验收。
