# 基础 QA 与模型路由

首批固定 Token API 通过 `pnpm --dir scrm/runtime platform` 独立启动。接口和知识包见 [AI 中台首批方案](../docs/ai-platform-first-release.v0.1.md)。现有 QA 和 Studio 使用各自的本机入口。

## 学员带货助手演示

配置型 `commerce-seller` 面向学员，是明确自称 AI 的抖音/小红书带货学习助手，可答平台问题、给初步选品方向并写文案。它已纳入 OPC 带货教练的选品、素材、发布指导和复盘流程，但当前只具备联网搜索，不具备 OPC 工作台商品推送或后台操作工具。提示词和演示问题见[演示题单](./docs/commerce-agent-demo.md)。它不读取旧版韩宇文档、知识库或实时商品后台，只使用通用建议与联网公开网页搜索。

本机 pnpm studio 从本目录私密 .env 读取配置，服务器使用 management.env。COMMERCE_MODEL=bailian/deepseek-v4.1-flash 仅切换 commerce-seller。另需 COMMERCE_BAILIAN_BASE_URL、COMMERCE_BAILIAN_API_KEY 和 COMMERCE_REASONING_EFFORT（low 或 medium）。此路由只接收文本。删除 COMMERCE_MODEL 并重启可恢复 agents.json 的默认模型。追问建议器仍需 ARK_API_KEY。搜索和商品工具使用各自的凭据。私密文件权限设为 0600，不提交密钥。

## 历史话术 PostgreSQL 迁移

历史搜索及旧 `ai-2-1` 检索仅使用私密环境中的 `SCRM_HISTORY_DATABASE_URL`，缺失时失败关闭，不回退读取 SQLite。语料、索引描述、完整 `history-source-v1` 会话与512维向量一起保存到 `scrm_history` schema；BM25 仍由相同中文分词器从 PG 语料建立内存索引，向量使用精确余弦距离，保留原 RRF、可选重排及接口。媒体文件、媒体清单及查询 embedding 缓存仍在 `SCRM_RAW_CHAT_DIR`，不属于本次 PG 迁移。媒体授权当前仍核对本地 `history-source.json/index.json` 的成员关系与摘要，因此有媒体的部署必须保留这两份与 PG 活动版本一致的只读文件；普通搜索和原会话正文不依赖它们。生产配置仍须显式指定该私密目录。

管理员预先在目标专用数据库安装 `vector` 扩展。运行服务只需 schema USAGE 和三表 SELECT；离线导入身份需要 CREATE schema/table 及 INSERT/UPDATE。导入不创建数据库、不 drop、不自动安装扩展，不与四源表混用。

已批准离线目录含原 `corpus.json`、`index.json`、`history-source.json`，保持内容及摘要不变。向量 JSONL 每行严格为 `{ "id": "F01-001", "vector_id": "原向量标识", "embedding": [512个有限数值], "metadata": {原元数据} }`，每个片段恰好一行且不得全零；SQLite 仅可由离线导出工具作为源，生产代码不读它。私密 URL 通过进程环境注入，不放命令参数或日志。执行 `pnpm --dir scrm/runtime exec tsx src/history-pg-import.ts /已批准目录 /已批准导出.jsonl`，仅输出摘要、条数和维度。此命令不调用模型。

三表为 `history_snapshots(corpus_digest,descriptor,source)`、`history_chunks(corpus_digest,id,vector_id,ordinal,chunk,metadata,embedding vector(512))`、`history_active(id=1,corpus_digest)`。先校验原文连续片段和完整摘要，再在单事务内导入并切换活动指针；保留旧快照，不覆盖同摘要快照，重复导入报错。切换前应停服导入并重启，核对三表行数、摘要与 HTTP 原会话定位；失败事务不改变活动版本。现阶段使用精确向量扫描，无 ANN 近似召回变化，大规模延迟仍待评估。

回放服务位于 `scrm/learner-replay/`：通过 `SCRM_REPLAY_DATABASE_URL` 显式连接本机专用 PostgreSQL，`requirements.txt` 固定运行依赖；`scripts/serve.py` 仅监听回环地址，默认路径前缀 `/replay`。`migrate_sqlite_offline.py` 仅用于离线读取旧库，排除旧审核记录；新运行服务、会话和审核均不依赖 SQLite。静态产物不携带真实会话或历史模型回放结果。公开访问路径与媒体来源须单独确认，不应因为迁移数据就自动开放匿名原会话入口。

2026-11-26 生产历史库已核对 3,025 条案例及 512 维向量，回放库已核对 10 个会话及 1,124 条媒体引用；有效语义检索、外部媒体及完整恢复演练不属于上述计数验收。

## 侧边栏来源白名单

侧边栏H5直连两个新版 `/api/ai/v1/agents/{teacher-twin|teacher-assistant}/answer` 时，可显式设置 `SCRM_SIDEBAR_ALLOWED_ORIGINS=https://lingxi-ai.tazhuyi.cn,https://lingxi-ai.tzyclass.com`。仅精确来源及新版消息契约允许不带Runtime Bearer；其他接口和旧协议继续使用原服务认证。允许来源不含页面路径、查询参数、通配符或 `null`，缺失来源的无Token请求不放行。部署前后分别核验预检、错误与成功响应的CORS头。

来源限制不是员工身份认证，非浏览器可伪造Origin。员工身份和业务权限由同事侧负责，不要求向Runtime传鉴定结果。白名单来源模式为这两个新版接口提供来源限定的服务执行上下文，不宣称员工已验证，不以缺少可信宿主结果拒绝；请求目标ID仅用于本轮上下文定位和消息一致校验。其他接口仍沿原服务认证与可信宿主配置。聊天读取需独立配置，缺失时明确返回503而不伪造历史。前端不保存长期服务凭据；Runtime到聊天服务的OAuth仍独立配置。保留会话一致性、最终复验、大小限制、两并发和处理截止时间。

## 平台答复的 SSE 角色模式（兼容服务认证与侧边栏来源模式）

现有 `POST /api/ai/v1/agents/{agentId}/answer` 可通过 `Accept: text/event-stream` 显式选择 SSE；默认保持完整 JSON，检索接口不变。默认继续使用服务端 Bearer Token 和原角色 scope；显式来源白名单仅用于前节说明的两个新版侧边栏接口。严格请求体、两并发和最多60秒截止时间不变。源码支持不等于当前环境已经启用，需分别核对发布版本、配置和网关。

- `accepted` 仅表示请求验证后开始处理；`progress` 只来自实际执行的安全阶段，包含 `requestId/stage/status`，没有逐字正文、百分比或原始 Trace 属性。步骤可能重复或不发生，不能预设固定流水线。
- 两个新版侧边栏接口按角色区分：老师 `teacher-assistant` 的SSE在模型实际生成期间返回 `delta:{requestId,messageIndex,delta,provisional:true}`，仅含正文，按消息索引累加。路由、工具决策、自检、推理过程不作为正文输出。隐私检查可暂存片段，不保证逐字到达，不能生成完再拆。学员 `teacher-twin` 无正文增量，只在最终result完整返回。JSON不启用模型流。
- 老师增量为未完成预览，最终result的replys整体替换预览并更新flags；error或未收到result断线都不得当正式答复进入发送流程。背压有界等待，不丢正文片段、不自动重连。
- `result` 一次携带原 `/answer` 完整成功 JSON（包括候选、结构化消息及判断标记），不另包装 `data`。`error` 为失败终态，携带 `requestId/status/code/message/retryable` 和可选安全诊断。流开始后的 HTTP 200 不代表生成成功，必须等待终态。
- 认证、请求体、并发等在流开始前失败仍返回原 HTTP 状态和 JSON。流开始后失败以 `error` 结束；只收到进度后断线是结果未确认，不能把半稿交付。
- 响应为 `text/event-stream`，设置 `Cache-Control: no-store, no-transform` 和 `X-Accel-Buffering: no`。每 15 秒可有注释心跳，不是业务进度；慢接收端会停止额外进度排队并在最终写出超时后关闭。代理须关闭缓冲并覆盖正常截止时间。
- 客户端使用支持 POST 与 Authorization 头的流式 fetch，不将 Token 放入 EventSource 的 URL。`id` 为本连接的请求 ID 与序号，不提供续传。非空 `Last-Event-ID` 返回 409 `SSE_RESUME_UNSUPPORTED`；没有幂等或结果找回，不自动重连重新 POST，避免重复生成计费。
- Runtime 正常时间生成后立即返回，**不创建三分钟定时任务**。同事侧按最终 `status` 分流：`REPLY` 进入既有正常回复流程、`HUMAN_REQUIRED` 人工处理、`CONTENT_REVIEW_REQUIRED` 内容审核，无需再从flags二次判断。发送权限、三分钟等待、已有自动发送调度、待发持久化和恢复均独立由同事侧既有业务规则掌握，不新增必须永远手动发送的要求。等待期新消息不取消旧轮、不重新计时；已有隐私、身份和最终复验不变。

## 可选的独立自检说明

独立自检默认关闭；仅服务端显式设置 `SCRM_SELF_CHECK_ENABLED=1` 时启用，未配置或设为 `0` 沿用生成模型自检。`SCRM_SELF_CHECK_ROUTE` 可选择已有路由，默认 `bailian-deepseek-flash`，模型名 `deepseek-v4.1-flash`；模型实际可用性及价格需单独核实，不因源码配置就视为已开通。

启用后只把脱敏后的问题和候选交给自检模型，不附带历史聊天或内部证据；不把输入脱敏当作候选违规。内部 `reason/selfCheck` 与对外候选分别检查：内部说明仍须脱敏，含受限词时使用安全说明或保留安全原自检，但不能把仅内部字段的命中计入候选违禁词或隐私标记。候选正文命中仍按原词表和风险规则处理，不增加模型调用、不修改业务转人工场景。自检继承整轮取消和截止时间，并有自身最长12秒超时；自检单独失败时保留原文，主请求取消不能回退成成功。不对已改为追问或链接纠正的输出追加无用自检。

内部Trace通过 `selfCheckCalls`、`selfCheckMs`、`selfCheckUsageKnown` 以及独立 `selfcheck.request` GENERATION的 `inputTokens/outputTokens/totalTokens` 计量；不扩展侧边栏出参或原严格计数字段。`generationUsage`不包含这次调用；供应商未返回usage或请求中断时不能据此认定零费用。诊断不记录自检输入、候选或凭据，也不改变发送许可。侧边栏不新增顶层 `reviewLevel`，而是在原五类 `flags` 后追加 `REVIEW_SUMMARY`：有效核心档位 `high/medium/low` 通过可选 `level` 透传，分别 `HIT/HIT/PASS`；缺失或非法档位返回 `UNKNOWN` 且省略 `level`，无候选不得显示绿色。原五类标记不变，已完成的核心检查未命中返回 `PASS`，缺失检查记录或图片理解尚未完成时保持 `UNKNOWN`，不能仅凭模型档位猜通过。新版侧边栏 `status` 按统一结论分流：明确人工原因优先为 `HUMAN_REQUIRED`，即使部分可答也统一 `replyType=human_required`；顶层 `reason` 和 `HUMAN_HANDOFF=HIT` 的理由须非空且具体，不得笼统写需复核。人工优先仍保留全部风险flags。其余 `partial`、原五项任一 `HIT/UNKNOWN`、综合档位非 `low` 或未判定为 `CONTENT_REVIEW_REQUIRED`；仅非partial/human_required、五项全部 `PASS` 且综合 `low` 为 `REPLY`。成功类型仅reply/clarification/partial/human_required，不再提供无需回复分支。正常生成含人工安全承接均须非空，无权限、技术失败、无效模型输出或空正文以 `FAILED` 失败关闭，不写固定假候选。明确禁词命中至少为 `high`，其他明确命中至少为 `medium`，不能被核心的 `low` 盖住；检查缺失且无明确命中时综合项为 `UNKNOWN`。正文长度不再单独升档。发送权限独立由同事侧既有业务规则掌握，`REPLY` 不表示已经发送，不改已有自动发送调度。JSON及SSE的完整result均包含该项；H5按code在候选标题栏旁显示紧凑状态标签，点击查看reason，不在正文下方另加提示卡片；仅老师可见，不得拼入学员消息。此为本地协议实现，未部署或修改侧边栏前端。

## 新版侧边栏语义消息契约（本地待部署）

本节为本地待部署契约，2026-11-25 13:10新增约束仅在本地更新，不代表共享测试环境或侧边栏已生效。学员 `teacher-twin` 成功 `replys` 为1～5条按顺序组织的语义消息，5条为硬上限；每条尽量50字以内为软目标，可为完整语义适度超过，不机械截断、不丢失后续消息，不凑满5条；老师 `teacher-assistant` 成功 `replys` 恰好1条完整答复，字符串内可分段，不返回多套方案。模型在同次生成内分条，不事后机械切分；合计16000字符上限不变，不增加token预算或模型调用。clarification可以多条短消息表达，但只追问一个关键问题；partial表示部分已答、缺口可追问，仍进入内容审核。老师当前 `question` 是老师本人对助手的提问，群聊只作背景，不能当成学员新消息或据此推测学员情绪；直接回答老师，仅明确要求拟话术时才写学员草稿。正常老师答复 `reason` 为空，不输出分析摘要；确需人工或内容审核时只返回具体必要原因。老师SSE增量的 `messageIndex` 固定0，最终result整体替换预览。两角色只改变受众表达，不表示多候选；旧协议与回放的独立字段不因此自动改变。

## 学员单轮回放

本机四源服务支持同步 `POST /api/ai/v1/replay-runs`。传入有序的完整 `history[]`、本轮多消息 `question.messages[]` 和回放时间，一次最终生成返回结构化 `reply`（本地待部署的新语义消息契约要求面向学员1～5条，5条为硬上限，每条尽量50字以内为软目标，可为完整语义适度超过，不机械截断、不丢失后续消息，不凑满5条；面向老师恰好1条完整答复；单条校验上限16000字符，模型预算不保证达到该上限；不据此宣称回放入口已加载新约束）、文字自检及长期记忆建议，不以传统 `text` 或审核展示文本覆盖结构化结果。[请求、响应与错误](../docs/agent-api/v1/01-teacher-twin.md#3-1-学员单轮回放)。

此入口请求体上限8MiB，普通 `/api/answer` 保持12MiB；均要求同源本机访问、显式 `X-SCRM-LIVE:1`、UUID `Idempotency-Key` 和各自严格请求schema。超限请求不缓冲地排空，保留2秒超时保护；回放错误使用 `status:'rejected'` 结构。首答与幂等重放都执行最终证据复验，失败关闭、不重新生成。自动发送不支持，始终 `automaticSendAllowed:false`；`status:'completed'` 仅表示本轮执行完成，不等于教练审核通过或发送许可，仍须读取 `reviewDisposition` 并人工审核。

## 四源回复的工具循环

进入统一回复服务后，两个角色默认使用模型提供商的原生函数调用。模型读取本轮原话和入口提供的完整历史消息，按需调用工具，看到结果后可以补查、换源，或调用 `finishLookup` 结束取数。最终回复复用现有重排、引用校验和交付模式。宿主可用 `lookupMode: 'single-pass'` 对照旧的单次选源协议。

- 四个 `search-*` 工具接收 `{query, topK?}`，默认 10，范围 1–20。Studio 的旧调用仍可用 `question`。一轮中可以按两个不同诉求查同一个源。决策模型每次最多看到三段短摘录，最终生成最多用四段 RAG 正文、合计六千字符。
- `getPlanEntitlements({plan?})` 读取已有 3-1 标准套餐目录。省略档位返回目录，指定档位返回该档的标准条款。
- 宿主在 `createUnifiedReplyService` 注入 `learnerEntitlementProvider` 并传入已授权的学员绑定和业务线后，模型可用 `listLearnerEntitlements({})` 查本人权益，再用 `getLearnerEntitlementDetail({ref})` 查剩余量和有效期。接入方需在列表和详情两端校验归属。真实 ID 留在宿主，本轮临时引用在请求结束时失效。生产 Java 适配器待接入。
- 每轮最多四次模型工具决策、八个工具请求，之后沿用现有最终答复及教练审核逻辑。原样重复的调用不会再次执行。统一服务结果的 `lookupSteps` 记录工具名与轮次；`observed` 分别统计决策、embedding、重排和生成调用。已有的索引就绪检查仍在统一服务入口执行。

生命周期回放可在统一服务输入提供 `replay.currentTime`、`currentMedia`、`historyMedia`。当前图片、视频随模型请求发送，完整历史正文携带附件消息引用，模型按需打开历史原件。时间取本轮末条消息，调用方按当时可见范围传入历史，随后老师原答只在查看器对照。每轮首批尽量并行选择相关且独立的知识检索。

## 中台统一回复候选（仅本地，默认关闭）

显式设置 `SCRM_PLATFORM_UNIFIED_REPLY=1` 后，平台 `teacher-twin` 与 `teacher-assistant` 答复改走共享 `unified-reply`，`ai-2-1` 和历史搜索保持旧链路。未设置时全部沿用旧链路。`NODE_ENV=production` 开启候选会在启动前失败关闭，不能通过修改环境模式绕过保护。

此候选只接受服务 Token 已授权的角色 scope，以 `local-development` 租户与 `platform-service:<已鉴权service>` 身份执行。普通文本请求不推断真实客户身份或个人权益；`context` 只有在可信宿主解析器配置完整时才绑定学员，`conversation` 只在聊天客户端显式配置后读取指定会话；两者可在身份与目标严格一致时组合，也可将 `context` 与完整 `turn` 组合，详见下方聊天输入契约。正文租户、操作者、凭据及事实注入仍拒绝。转入统一核心时保留平台入口已接受的全部历史与文本，不再默认裁成最近6条或每条1000 UTF-16单元；入口自身的严格schema与请求容量限制仍生效。非空 `referenceText` 返回400，不静默丢弃。两个老师角色的 `sources` 保持旧契约空数组，不伪造2-1的 `sourceRef`；指南链接通过核心校验后保留于最终正文。

默认 `coach_review` 模式返回审核展示 `answer`、`candidateText`、`reviewDisposition` 与 `automaticSendAllowed:false`；质量缺口不会隐藏已生成且安全的候选，生成失败不造稿。显式 `strict` 模式才对人工确认/无需回复返回409。策略拒绝422；最终复验返回false为409，复验异常为503；不返回原始模型诊断，不回退旧引擎。保持既有两并发限制和超时取消，资源在首个请求时懒加载，关闭平台时释放。`/ready.unifiedReply`包含 `enabled/initialization/realContextConnected/hostResolverConfigured/archiveClientConfigured`；配置完成不等于真实业务联通，也不证明四源已就绪，每轮仍检查活动索引。工程验证使用合成只读仓库、真实回环HTTP和供应商wire模拟，未调用真实客户接口或付费模型，本轮源码尚未部署。

## 启用四源 RAG 本地试用

本整合分支默认让本地 Studio 两角色与新建批次使用共享四源核心；`SCRM_FOUR_SOURCE_RAG=0` 可显式保留旧课程工具诊断模式。历史批次按其 manifest 继续选择原执行器，不用新默认重解释旧记录。试用使用回环 PostgreSQL + pgvector，需准备好下文的专用数据库、活动索引和私有资料文件。Studio 启动时检查四个来源均就绪。现有公司中台和 Studio 镜像继续使用 `platform-server.ts` 与 `platform-studio.ts` 入口；本次未将这些生产接口迁移或部署。2-1 向量迁移另行实施。

### 同事新增能力整合（2026-11-13，本地未提交）

- `company-context.v0.1.md` 及适配四源的学员答疑约束进入共享生成提示。两角色只改变受众与表达，不扩大资料权限。保留公司事实的历史日期、主体与授权边界。
- 一次生成 `outcome / replyMessages / selfCheck / memoryCandidates`，兼容旧 `text / citations` 合成客户端。公开兼容字段仍为 `text` 与四源 `sources`；`replyOutcome` 区分 reply、clarification、human_required、no_reply，不与检索 outcome 混用。
- `selfCheck` 仅为模型自检诊断，不是独立 judge、准确率或业务确认，不自动触发重写。记忆候选仅接受当前问题逐字支持的设备/学习目标，脱敏后返回；不持久化、不声称已记住。
- `unified-reply-tools.ts` 由宿主确定性读取版本化 `courseTimePolicy`，只在相关问题提供3-1通用直播时段，不能推断具体日期、回放或调课；其他业务线返回 not_applicable。记忆固定 not_connected。注册为真实只读工具，统一核心直接取本地只读事实；`auxiliaryTools` 是宿主处理记录，不伪称模型调用轨迹，不增加收费调用。
- 严格模式下，四源健康空结果只有明确公司背景问题或适用ready时间事实可进入受限无四源生成；审核模式允许生成待审候选并标注无证据风险。记忆未连接不等于已有个人事实；授权与证据合同失败不能被普通来源不可用掩盖。指南由宿主校验后提供原链接。
- 当前默认审核模式保留安全候选与风险标记，生成失败无候选如实失败；只有显式严格模式对human_required/no_reply返回409、`text:null`。Studio展示审核候选但不会实际发送，工作流和评测保留安全白名单诊断。去掉正文引用标记后重新校验URL、隐私和策略，再追加可信指南链接。输出前最终复验保持；本项目Studio使用Generate完整响应，底层流协议仅保留SDK兼容，不作为当前UI默认。
- 本地模拟测试不替代真实模型、业务审核或目标服务器验收；本次未重建向量、未部署或修改线上入口。

## 四源自主选源（2026-11-16）

本节保留历史单次选源策略说明，当前默认以上方“工具循环”为准；只有显式 `lookupMode:'single-pass'` 才使用一次模型选源。两种模式都不使用“业务QA默认并行/投机召回、其他三源补充”：从业务QA、教练案例、操作指南、业务文档四个工具中自主选源，只有选中的来源才执行召回，相关且独立的检索尽量并行。业务QA不再必选，也不在其他来源失败后偷偷补查QA。权限过滤、统一融合重排、父块预算与引用复验保持不变，不宣称端到端延迟一定降低；真实效果待集中评测。

## 操作指南链接型答案（2026-11-20，本地修复未部署）

默认工具循环仅在模型显式调用 `operation-guides` 时召回指南；兼容的单次选源模式也只有显式选择该源后才召回，同次路由可补充 `guideRequest: { queries: string[], only: boolean }`，查询为1–2个忠于问题的教程对象和动作，不增加模型调用或资料权限。已召回候选经标题规范化后明确唯一匹配，且整题只有教程诉求时，直接提供原标题及原链接，不调用重排和正文生成。问法如“抖音文字卡片法发布操作指南”与“抖音文字卡片法发布怎么做？”按同一教程处理；缺平台、多个同名来源、弱匹配不猜测。

混合诉求仍生成其余答复，明确指南作为独立链接附件，不再依赖模型是否引用，也不挤占正文Top4证据预算；链接仍由宿主根据原快照、版本及域名校验提供，不能由模型自造。指南摘要仅陈述标题和有原链接，不把“需要提示正文不完整”等旧目录指令交给生成器；本轮不改旧索引或文件版本哈希。URL解析失败时审核模式保留已生成且安全的候选，标记引用不足并移除失效链接；身份权限和正文证据撤销仍失败关闭。重放前复验原证据和链接。两个角色均先交教练审核，`automaticSendAllowed=false`。

工程验证使用合成只读仓库、真实回环HTTP模拟供应商与现有HTTP出口，不连接业务数据库或执行真实付费问答；不据此声称所有自然语言改写均已由真实模型验证。当前改动未提交、未部署。

## 安全与完整响应（2026-11-20，本地未部署）

Runtime仅加强自身可信上下文检查：所有模式均复验操作者、租户、业务线及客户绑定；授权拒绝和候选合同破坏不能当普通不可用被其他来源掩盖。HTTP首答和重放均执行最终证据复验。未改企微登录、JS-SDK验签、现有员工上下文或tc-cloud接口，不新增客户接口票据要求。纯媒体占位及不支持的用户媒体片段明确拒绝；正常文本保留，不宣称已接入OCR/ASR。

本项目Studio注册 `forceGenerate:true`，原生会话偏好层强制Generate并禁用Chat Method切换，旧线程的Network/Stream偏好不能覆盖。使用原生完整JSON接口，不把完整答复再包装成SSE；未指定该可信默认的其他Agent不改变。底层SDK stream兼容方法仍保留，不代表项目界面继续使用。Studio源码改动需要重新构建发布后生效。

四源不设置人为来源权重，保持原有等权排名融合、统一相关性重排和多诉求候选预留；只有模型显式选择的来源才召回，明确适用的指南仍作为独立链接答案。按2026-11-20用户决定，移除本轮来源权重模块、配置入口和相关测试，不保留隐藏开关。本轮不重建活动索引、不新增真实模型调用。

## 企微聊天只读适配（2026-11-20，本地未部署）

依据《企微聊天记录查询接口文档(1).md》，`wecom-archive-client.ts`提供服务端OAuth2客户端凭据认证、Token缓存及并发共享、401最多更新一次、单聊/群聊只读查询。配置只通过可信构造参数传入，保留Base URL的路径前缀（如`/prod`）；HTTP仅允许显式回环测试，真实地址须HTTPS，不跟随重定向。单次响应限制2MiB，错误仅受控分类，不返回服务端正文、凭据或原生身份。不会读MongoDB、修改tc-cloud或重做企微JS-SDK验签；内部查询范围沿既有服务，不另建员工客户访问名单。

`createWecomConversationReplyService(options, archiveOptions)`显式组合现有统一回复与聊天客户端；可信宿主调用时提供`conversation:{chatType:'single',staffUserid,externalUserid}`或`{chatType:'group',staffUserid,chatId}`，可带`anchorMsgId`，以及已有租户、操作者、业务线和`deliveryMode:'coach_review'`。公开核心请求不能指定URL或OAuth凭据。组合函数本身不监听新端口；现有平台`/answer`通过下述可选字段及显式开关使用它，普通请求不会因加载模块而自动读取聊天。生产门禁保持，真实侧边栏传参及测试配置待联调。

已知锚点仅取该消息及之前40条；无锚点按固定结束时间查询总数及最后页，再以最新消息为锚点取得相同窗口。拒绝读取期间计数变化，不把page1最早记录当最近聊天；按文档发送时间升序、seq仅同时间打平且保字符串。返回前和重放均比对所读消息摘要及原核心证据。单聊检查双方及接收者、群聊按roomId校验；只读指定会话，不自动归档到共享案例库。人工员工消息带发送者标签，以不可信对话背景传入，不冒充AI已发承诺。统一核心保留该入口已接受的完整历史，不再额外裁成6条；会话读取窗口仍受上述锚点与40条范围限制。

语音直接复用tc-cloud腾讯云ASR：仅来源SENTENCE/FLASH、状态SUCCEEDED且非空文本可作问题；NONE、PENDING、PROCESSING、FAILED及成功空文本分别保留不可用说明，媒体displayStatus不作为转写成功判断。不重复调用ASR，不下载录音或图片。不完整复合消息及未读取的图片/视频/链接内容不伪装已理解。旧文本兼容模式未指定手工问题且最新消息不是可用客户文字/转写时，不调用模型；手工问题可带不可用媒体背景，仍标记缺口。结构化模式的媒体原件与目标选择见下节。群聊保留参与者区分，组合学员引用时须显式绑定并复验目标，不把整个群上下文套成单个学员画像；真实业务接线仍待联调。

验证仅使用合成消息、真实回环OAuth/查询HTTP与模型供应商wire模拟；未获取真实客户聊天、未调用付费模型、未提交部署。没有配置真实凭据，不宣称侧边栏已接通。后续需向可信宿主接入测试环境参数并验证实际消息结构、最新定位与媒体状态；不把文档示例当成真实联调证据。

### 现有答复接口的聊天输入（本地工程接线，未部署）

仍使用 `POST /api/ai/v1/agents/{teacher-twin|teacher-assistant}/answer` 与已有平台服务Bearer认证，不新增侧边栏员工票据或查询范围ACL。服务端须同时设置 `SCRM_PLATFORM_UNIFIED_REPLY=1`、`SCRM_WECOM_ARCHIVE_ENABLED=1`，并配置 `SCRM_WECOM_ARCHIVE_BASE_URL`、`SCRM_WECOM_ARCHIVE_CLIENT_ID`、`SCRM_WECOM_ARCHIVE_CLIENT_SECRET`；凭据只放私密服务端环境，绝不填请求正文。缺凭据启用时启动失败，未配置却提交聊天引用返回503 `CONVERSATION_NOT_CONFIGURED`。`/ready`的`archiveClientConfigured`只说明客户端已装配，`realContextConnected:false`仍提示未证明真实服务连通。

输入可选 `conversation:{binding, businessLine, mode, anchorMsgId?}`，`binding`沿上述单/群结构。`mode:'manual'`默认，须提供非空`question`；以会话背景回答手工问题。`mode:'latest_customer'`须提供`anchorMsgId`且省略`question`，只针对指定客户消息文字/有效转写生成候选，不是自动发送。必须显式业务线，不猜班期或权益。聊天模式不接非空`history/images/referenceText`。允许与可信宿主`context:{wmId,staffUserid,conversationId}`组合：单聊的`wmId`须等于`externalUserid`、员工须相同；群聊必须显式提供`targetCustomerUserid`且等于`context.wmId`，`context.conversationId`须等于`chatId`，员工及实际读到的目标也须一致。`context`仍是待可信宿主鉴权解析的引用，不是正文声明即可授予的身份或画像。`ai-2-1`或旧引擎不接聊天引用，不降回旧链。

成功仍返回既有审核候选字段、`automaticSendAllowed:false`，额外返回安全`conversation`元数据（会话类型、实际锚点、条数、媒体缺口），不返回聊天正文或原生参与者ID。转写未就绪/锚点非客户消息为409 `CONVERSATION_MEDIA_PENDING`；空会话或锚点不存在为409 `CONVERSATION_EMPTY`；消息变化为409 `CONVERSATION_CHANGED`；结构或会话身份不一致为400 `CONVERSATION_INVALID`；聊天服务认证失败503 `ARCHIVE_AUTH_FAILED`，不可用503 `ARCHIVE_UNAVAILABLE`，超时504。错误不透传tc-cloud正文或凭据。真实回环HTTP已覆盖平台认证→OAuth→单/群聊→现成语音转写→两个角色统一核心；真实凭据、线上路由与客户数据尚未验收。

### 平台完整单轮与存档结构化选择（2026-11-21，未提交未部署）

仍使用上述两个角色的 `/answer`，不把本机 `/replay-runs` 当平台路由。正文 `turn` 接收完整 `learnerTurn`（`agentId/businessLine/currentTime/context/history/question.messages`），`agentId`必须匹配路径；不能与旧`question/history/images/conversation/referenceText`混用。可另传可信宿主`context`，但`turn.context.student.id/teacher.id/conversation.id`须分别等于外层`wmId/staffUserid/conversationId`。消息引用不替代授权。

`conversation.structuredTurn:true`选择存档结构化单轮，默认`false`保持旧文本兼容。不再额外截成6条或每条850字符，但仍只读授权锚点窗口，不全量抓取；返回安全元数据`archiveWindow:{pageSize:40,scope:'authorized-anchor-window',completeArchive:false}`。图片/视频只有`mediaUrl`通过既有COS白名单且`mediaStatus:'READY'`才桥接原件；`mediaUrl/mediaStatus/replyToMessageId`均为待tc-cloud实证的候选字段，后者仅同名透传，不宣称实际服务已支持。语音只复用现成成功ASR，不新增转写调用。

结构化成功保留`status/reply.outcome/reply.reason/reply.messages/selfCheck/longTermMemory`及审核字段，顶层和审核内`automaticSendAllowed:false`；平台附加`requestId/agentId/audience`、审核展示`answer`、候选`candidateText`及`replyMessages:string[]`。结构化失败仍为固定平台错误信封，不透传核心raw诊断。核心默认新模型路径支持`forTurn`并按请求克隆配置，不共享可变单轮状态；存档结构化路径以`mediaUnderstanding:'text-transcription-and-available-media'`说明使用文本、现成转写及可用媒体桥接；该字段只表示处理路径，不证明原件已被真实模型成功理解，不能据此宣称媒体服务已验收。

本轮付费调用为0；新增正式入口、双角色绑定、画像组合、窗口全文及媒体桥接的本地隔离回归共1082项，1037通过、0失败、45跳过；类型检查通过。新功能未提交、未部署，现server仍为`9ec`；生产门禁、原认证与票据要求不变。

## 图片主线与可选观察兼容（2026-11-21，本地未发布）

当前主线把本轮原图直接交给支持媒体的模型，不先压成观察摘要；生命周期回放携带完整历史与媒体引用，历史原件按需打开。下面的图片观察提供者仅为显式注入时的可选兼容路径，不是新主线默认，不把历史图片未重读提示视为主线必须行为。

统一核心及现有平台两个角色的答复接口可选接收 `images:[{mediaType,data}]`；`data`为严格Base64，不接收外部URL，格式为PNG/JPEG/WebP，最多4张、单张2MiB。手工请求仍需非空文字问题，纯图片不与旧问题自动拼接。平台和本地12089答复请求体硬上限12MiB，搜索上限不变。这是旧`images`兼容输入；存档原件候选桥接见上节，仅通过媒体状态与COS白名单后适用，不等于真实企微图片已接通，也不新增ASR。

兼容观察路径显式设置服务端 `SCRM_IMAGE_UNDERSTANDING_ENABLED=1` 才装配图片观察，默认0；选择该兼容路径但未配置时返回503 `IMAGE_UNDERSTANDING_NOT_CONFIGURED`，不代表原图直传主线也必须启用观察提供者。默认复用已声明支持图片的百炼路由；图片存在时增加一次结构化视觉请求（最多20秒），纯文本不增加请求。观察仅描述可见内容及不确定性，先脱敏、策略检查和限长，再以不可信消息背景进入原四源核心；不改问题原文、可信个人事实、权限或业务线，不以截图证明权益或退款状态，不保存图片记忆。模糊图返回partial而非假装完全识别；请求或结构失败返回502 `IMAGE_UNDERSTANDING_FAILED`，不自动重试或以纯文字结果假装读图。原有总超时和取消仍有效。

成功输出 `mediaUnderstanding:{imageCount,status:'observed'|'partial',authoritative:false}`，它只表示视觉返回了符合合同的观察，不证明识别内容真实正确。原图、观察原文不进诊断或遥测采样；观察节点仅记录模型、HTTP状态及供应商用量。Generate仍一次完整输出，教练审核及`automaticSendAllowed:false`不变；当前轮图片才送视觉，历史图片仅留下未重读提示。身份、学员绑定、授权范围、图片或观察提供者变化时撤销候选。

回归入口 `node src/run-tests.mjs` 在测试Node及继承环境的子Node预加载`test-loopback-only.mjs`，清除代理，禁用默认遥测；仅允许回环TCP/HTTP与本地IPC，拒绝外部TCP/HTTP/DNS及UDP，`data:`仅本地解码。此为测试进程防护，不是操作系统防火墙，不能防御显式移除预加载的独立进程或本地服务自行转发；不授权访问测试机。真实接口、模型付费和部署仍须单独批准。测试使用合成图片与真实回环HTTP，不代表已验收真实视觉准确性。

## 四源运行时 Langfuse 采集（2026-11-17）

显式开启 `SCRM_LANGFUSE_ENABLED=1` 后，共享 `createUnifiedReplyService` 为实际请求建立隔离上下文，节点结束即异步发送到现有本地 OTEL 接口，不等批次结束。记录 route、所选各源 retrieval、embedding、rerank、generate 与供应商请求的真实起止时间、模型、安全状态和错误分类；四源默认禁止采集问题、历史、检索正文、答案和原始错误。未开启时不初始化导出器。队列最多256项、最多4路发送；导出错误只输出安全诊断并累计失败数，不重试模型、不改变答复。进程退出前可调用 `flushRuntimeObservability()` 等待在途发送；不保证进程强杀时不丢遥测。

供应商信封的真实 usage 只记在 `model.request / model.embedding / model.rerank` 节点；正文或schema校验失败仍保留已收到的用量，缺失不补零、不推算，不在父节点重复记账。embedding/rerank 仅有 total 时不伪装输入/输出分项；供应商未提供费用时不生成费用。公开答复的 `generationUsage` 仍只表示生成用量。

可信宿主可在调用上下文传入 `experiment: { datasetId, itemId, runId, runName }`，这些字段不是公开问答输入；`datasetId` 必须是 Langfuse 中真实存在的数据集 ID。该入口默认不采集问答正文；显式设置 `captureContent: true` 时才在实验根附带当题问题与最终答复（去控制字符并限长 4000 字符），证据正文、历史与凭证仍不采集。Studio 既有的质量批次实验发布路径保持不变；需要实时逐节点实验时使用下方正式批测入口。

正式批测入口为 `pnpm --dir scrm/runtime qa:batch`，替代未跟踪的临时摘要上传脚本。必须设置 `BATCH_INPUT` 与 `BATCH_OUTPUT`，输入为 `[{"id":"合成题号","datasetItemId":"真实Langfuse条目ID","input":{"question":"合成问题","agentId":"teacher-twin","businessLine":"3-1","history":[]}}]`。可选 `BATCH_CONCURRENCY`（1–8，默认1）、`BATCH_LIMIT`、`BATCH_ROUTE`；关联实验须同时提供真实的 `BATCH_DATASET_ID / BATCH_EXPERIMENT_ID / BATCH_RUN_NAME` 并开启 Langfuse。该入口按题显式开启 `captureContent`，实验根可见问题与最终答复；逐节点调用树仍只含模型、用量、耗时与安全诊断。每题结果按输入顺序立即写入指定 JSON 文件，结束等待导出；发生遥测失败时以非零退出码报告。该入口会执行真实模型，必须另行授权后运行；本次未执行真实题集。

## 200题问题优化与验收口径（2026-11-17）

基于11月16日分析报告，先区分旧批测提交与当前实现；以下指标是待复测验收目标，不是已取得的线上效果。不得用模型自检分数替代人工事实核验。

| 报告项 | 优先级 | 当前策略与落地方向 | 预期效果 / 验证指标 |
|---|---|---|---|
| A 路由失败 | P0 | 保留缺失列表归一化；仅JSON/schema错误最多修复一次，共用原超时预算，不重试认证/网络错误，不把短问句强行路由到通用源 | 缺失列表样本不再502；非法来源不得进入检索；正常route 1次，修复路径最多2次 |
| B 引用泄漏 | P0 | 入选父块连续编号，正文去标记下沉至共享管线；先验引用合法性、后清理，不隐藏伪造引用 | HTTP与管线直调内部标记泄漏率0；未知引用拒绝率100% |
| C 零引用答复 | P0 | 知识答复必须有本轮有效引用；澄清、转人工、可信宿主时间事实与受限公司背景单独计量 | 知识reply有效引用覆盖率100%；业务正确率另由老师盲评，不能由引用数量推断 |
| D 选源不一致 | P0 | 当前已统一四源显式选择，零来源零召回，不追加QA；来源选择不等同于权限，继续验证宿主scope/版本/撤权 | 实际调用来源与声明一致率100%；未授权证据进入答复0次 |
| E 静默失败 | P1 | 保留来源失败/超时告警与partial；取消不计供应商故障；诊断只记录受控分类，不输出凭据或原始错误正文 | 影响最终证据的来源失败告警覆盖100%；故障率分母排除取消；撤权必须失败关闭 |
| F 策略误伤 | P1 | 不擅自豁免教学否定语境；当前提示要求同次生成内重新组织完整句子，保留末端严格拦截，不机械删词 | 对照题人工判定误伤率目标≤1%；禁止字面输出0；不得以降低拦截率单独作为效果证明 |
| G 提示词膨胀 | P1 | 保留不可关闭的4完整父块/6000码点预算、父块去重与单次重排生成；不引入跨身份答案缓存 | 证据≤4且≤6000码点；正常路径rerank/generate各≤1；输入token p50相对旧批次下降目标≥40% |
| H 复现缺口 | P2 | 使用仓库现有评测入口与合成回归；固定代码/提示词/策略/索引版本、模型、并发、题集哈希，旧外部执行器不冒充已入库 | 每题可关联caseId/attempt/trace；工程成功、业务可用、降级与拒答分开统计；200题相同条件重跑 |

时延验收建议：同一题集、索引快照、供应商模型和并发下比较端到端p50/p90、route/recall/generate耗时与输入token。首轮目标p50≤9秒、p90≤14秒（旧值11.8/17.8秒），目标尚未实测；取消投机本身不保证更快。必须同时满足人工事实准确率不下降、来源越权/引用泄漏为零，才允许灰度扩大。预算是码点限制而非token上限，固定提示词开销需单列。200题中1例相当于0.5个百分点，不能据单批小差异宣称显著改善。

兼容范围：保留现有四源开关、旧批次manifest、公开text/sources字段、可信指南链接与生成前后撤权复验。不自动部署、不发送学员消息、不重建索引、不更换模型、不自动触发真实付费200题。建议先合成回归和类型检查，再20题定向真实冒烟，最后200题同条件对照及老师盲评；失败回滚本分支，不修改历史结果。

## RAG基础阶段（2026-11-11）

新增 `rag-document.ts`（规范化与中文递归父子分块）、`rag-model.ts`（百炼Embedding/Rerank安全适配）、`rag-store.ts`（独立PostgreSQL+pgvector草稿/发布/撤回与向量检索）及显式 `rag-probe.ts` 合成验证入口。当前是内部数据层，不挂现有Agent，不代表完整RAG上线。

当前默认参数（2026-11-11用户确认）：父1200／子350／重叠50，按Unicode code point计，不是Token；标题/问题/表头计入预算。QA短块不拆问题答案、长QA重复问题，表格重复表头且完整行装箱，超长行明确拒绝。两次调用配置、版本、权限元数据变化不复用旧块ID。单文档上限2MiB，限制输出块数/展开总字符数防误配置。输入为规范化Markdown/QA/表格JSON；尚未做通用Office/PDF自动解析。新参数是当前采用的工程配置，不代表真实语料效果已优于旧2000/600/80。旧配置仍可显式传入；配置变化生成不同块ID，同来源版本重导会明确冲突，需新索引/版本，不静默覆盖或付费重建。

文本Embedding已用合成文本实测 `qwen3.7-text-embedding` 与 `qwen3.7-text-embedding-flash` 返回1024维；重排 `qwen3.7-text-rerank` 可调用。只证明端点可用和小样本闭环，不证明质量优劣。模型不同即使维数相同也不混检；无自动fallback、无SDK隐式重试、不跟随重定向。1024是本阶段固定配置，变更需新索引。

本地独立容器 `scrm-rag-postgres`，回环端口12088，数据库scrm_rag，卷scrm_rag_pgdata。不要连接或迁移Langfuse的PostgreSQL。私密连接配置在仓库忽略的 `.workbuddy/rag-local.env`，不提交或输出连接串。容器是本机开发用途，生产凭据权限和数据库部署另评审。

数据表：rag_documents（原规范化内容、来源/版本/作用域及发布状态）、rag_parents、rag_children、rag_embeddings（按模型隔离）、rag_publication_audit。导入一律先draft；即使输入approved，也必须可信宿主显式publish；同来源作用域只能一个published版本，不自动选新；版本/审批元数据变化须新版本，不支持静默改审批。publish仅内部方法，不是生产审核身份入口。检索在SQL中限定租户/课程/课程版本/受众/published/模型，返回子块与同权限父块；withdraw后新查询不再召回。当前小库采用精确余弦检索，尚未建ANN索引。

显式数据库测试：在服务端进程注入SCRM_RAG_DATABASE_URL后执行 `pnpm --dir scrm/runtime exec tsx --test src/rag-store.test.ts`。普通test不带该变量时会明确跳过数据库集成用例，不能算数据库已验收。真实付费合成probe另需 `SCRM_RAG_ALLOW_PAID_PROBE=1` 才能运行 `src/rag-probe.ts`，只处理代码内合成资料并在结束后撤回。标准/Flash效果横评、BM25/RRF混合召回、检索服务、父块上下文预算、回答证据引用、Agent/v1接线与Langfuse检索跨度追踪仍待后续；不把现有课程Skill或未审核QA自动导入发布。

## RAG回答服务接线（显式工厂，默认不挂载）

新增 `RagRetrieval` 执行授权集合内中文双字gram BM25＋向量召回、RRF去重、文本重排及撤回重查。小库完整集合最大2000子块，超过明确失败；不是生产大库索引实现。回填最多4父块、共8000 UTF-8字节，完整块跳过不剪裁；字节预算不是Token预算，生成总预算尚需按真实语料调优。

`createRagAssistantServer` 位于 `src/rag-service.ts`，由可信宿主注入 `authenticate`、`resolveScope`、独立 `RagStore`、`RagModels` 及原运行库；不自动listen、不提供默认企业身份、不发布资料。保持现有老师助手v1 create/get/lookup/cancel契约，source按OpenAPI最小白名单返回。学员分身目前可使用同一后端执行器做隔离测试，但现有公开v1仅老师助手，未扩大角色协议。

RAG专用生成复用QA传输与角色受众，使用独立 `rag-grounded.v1` Prompt、JSON对象模式、一步生成，并关闭旧业务工具与Skill，避免从未授权文件补证据。无候选不调用生成；模型自报insufficient返回clarification；未知引用或非JSON明确失败，不降级成自由回答。引用校验只能验证身份和来源集合，不证明语义有据，仍需质量评测。生成前后及结果GET/取消实际返回前复验范围和发布状态；同key只读找回不重新生成。权限版本/班期细粒度契约尚需tc-cloud实际接线，不把测试resolver当生产认证。

`RunRepository` 仍SQLite，本轮不迁库。新增rag字段与安全execution错误元信息能持久化，失败/取消答案不暴露；模型返回后JSON/引用校验失败仍保留已知Trace和用量。用量合计包含Embedding/Rerank时输入输出分项不伪造；没有返回已知用量的失败仍未知。默认普通QA行为保持不变。

RAG的Mastra观测禁采集问题、父块和答案正文，只保留安全运行字段；来源指纹和模型版本作为元数据。当前自定义 `TraceSession` 的检索跨度用于本地执行链，尚未单独投影为Langfuse的独立Embedding/Rerank observation，不宣称Langfuse逐阶段完整成本账单。显式设置 `SCRM_RAG_PROBE_ANSWER=1` 与付费probe开关，可通过真实HTTP v1验证合成RAG回答；probe每次使用独立合成租户并最终撤回，不改普通服务端口。

## 链接型答案（默认关闭外发）

`kind: 'link'` 资料使用原始 `link: { label, url, shareApproved, verification }` 与不含URL的描述blocks。HTTPS分享域仅允许飞书子域、www.kdocs.cn和drive.weixin.qq.com；拒绝凭证参数、伪装主机和控制字符，不自动访问原网址。URL仅留资料元数据，不送Embedding或生成模型，标题/问题描述做检索。

宿主显式 `allowGuideLinks: true` 且来源已发布、shareApproved=true、当前scope及模型可见时，服务端从原始元数据组装一条label+URL；verification=unverified附未核验访问提示。不以模型返回URL为真，不按文件名猜地址；保留原始URL大小写/转义/query顺序。模型只引用来源ID，生成URL会被拒绝。结果读取复验原链接和当前开关，宿主关闭开关后也拒绝返回旧链接结果。v1仍只用summary和现有Evidence字段，内部childId/link元信息不透传。

真实指南/3-1 QA只读整理结果位于被忽略的 `.workbuddy/output/material-review-20261111/`，未经发布、未调用真实Embedding，隐藏业务表不进入RAG。结构化超链接核查后指南46条均有URL（45唯一），包括12条仅显示视频文件名的微信网盘链接。第38行标题/文件名疑似错配，排除评测候选；第34/46行重复保留双出处待去重。77条老师原答、42问题的84条既有模型输出分别保留，模型输出不作为教师知识。第一版纯文字读取统计已在治理摘要更正。

### 多答案QA来源管理（2026-11-12）

本地导出的《3-1QA审核版总表》3829条与《课程QA》933条共4762条来源记录，保留全部answerVariants、修改意见和unknownFields，导入时正式answer为空，不按A1/文件名/修改时间选择终版。`knowledge-external-import.ts`先全量校验再按100条短事务幂等导入，原始单元格和来源ID稳定，业务归属姓名列不导入，常见手机号/凭证脱敏。新数据2170条标记course-support、2592条标记sales-conversion，仅用于管理筛选，不推断班期；销转记录不能发布到当前课程RAG。旧数据未做分类的仍标为unclassified，不静默改写。

本地管理统计为4885草稿＝4839QA来源记录＋46指南；其中76条正式答字段非空、4763条为空，但非空不代表已审核。两份新表精确问题去重3828，加旧77后3905，只是问题文字比较不是语义去重。目录与概览使用managed实时数量，prepared仍指原问题收集表。页面可查看只读原始答案版本/修改意见并编辑独立正式答案；保存不会修改原变体，人工审核及付费发布仍分开。不自动批准或向量化，真实已发布为0。

### 平面QA新版（2026-11-12晚）

`flat-qa-contract.ts`与`flat-qa-store.ts`新增独立flat_qa_entries/revisions/audit/imports，固定本地管理scope，不按来源、课程、domain分类；公开列表/详情仅Q、多答案A1/A2、待核标记和版本，来源与旧record引用留内部审计。`flat-qa-import.ts`按trim精确Q合并：四新文件有非空答案时替代旧候选集合，新文件之间不同答案并存、同文答案去重；新空答不得抹去旧答案。旧独有Q保留，意见/编辑指令仍标记待核，不自动生效为回复证据。导入先全库预览，绑定来源hash/目标版本和旧source版本；来源人工编辑或目标人工编辑出现变动时冲突阻断，不覆盖。持久化批次幂等，同key重放不追加版本，编辑expectedRevision防丢更新。

新库实际4133问题/4275答案/101待核/2缺答，旧4885来源档案不改。GET `/internal/rag/v1/flat-qa` 支持q/page/pageSize，GET `/:id` 与 `/:id/history`，POST `/:id/edit` 要同源、自定义确认header、UUID幂等键和严格schema。批量导入没有通用前端seeds入口，只通过可信本地适配器执行。页面默认平面问答，操作指南单独切换，旧目录仅折叠追溯；请求15秒超时显式报错而非永久加载。该库仅草稿管理，不连接Embedding或发布；四检索Tools、教练案例处理和统一回复链仍待后续实现。源Excel、会话SQLite未修改，原始聊天未外发。

### 四源回复编排核心（2026-11-12晚，未接现有入口）

`multi-rag-contract/router/pipeline`采用business-qa默认投机召回与模型选源并行；route为必需依赖，不再关键词判断，也不做规则fallback。模型仅选择coach-cases/operation-guides/business-docs并生成各自query；needsKnowledge=false时取消并丢弃默认QA，不重排生成，返回not_applicable给宿主常规对话处理。身份与业务线来自可信工厂，工具参数不能覆盖。所有召回结果经scope、版本、发布态及正文重验后统一最多40候选重排一次，最多4完整父块/6000 Unicode codepoints给一次生成；不是token预算。重排分数不作回答置信度。生成前后重验全部选定证据，撤回或改文失败关闭，未知引用和模型生成URL拒绝。

`multi-rag-model.ts`复用受信模型路由/凭据配置，发送单次OpenAI-compatible HTTP JSON请求，禁止tools/自动重试/重定向。路由与生成使用独立系统约束，近期消息和证据作为数据，不执行其中指令。QA默认召回不是默认正确，教练案例不覆盖当前事实或跨线权益，冲突不强行拼答。显式localTest仅允许127.0.0.1 HTTP用于wire mock，不修改生产地址白名单。该客户端尚未接入现有runQa/Studio/实际工作台，未进行真实付费模型验收。

`multi-rag-tools.ts`封装四个原生只读检索工具，不能导入、发布、生成或传入任意scope。`multi-rag-adapters.ts`只读已发布RagStore，召回使用BM25与向量RRF但不各自rerank，源归属白名单来自宿主；空发布库不调用Embedding。当前平面QA、原始会话及3-1还原包未据此自动发布。新工厂未注册旧Mastra聊天入口，不重启被取消的服务。

`reply-policy.ts`提供显式宿主注入的字面禁词guard：生成提示与生成后校验双层，命中不返回候选/不自动替换/不重试。2026-11-12原表135条唯一规则已只读提取到ignored reply-policy.json，宿主自动装载尚未接；A112模式样文字只按原字面处理，未擅自正则化，当前case-sensitive且无同音/空白归一化。旧提示词只借鉴自然克制、不编事实、少重复催促；不沿用谎称真人打字，旧转人工JSON真值与标题矛盾未照搬。完整名单135自检通过；联合33项核心/真实本机HTTP/真实PG隔离合成测试通过，不能替代真实语义路由、供应商兼容或业务资料验收。

### 四源真实索引与本地试问（2026-11-12费用授权后）

用户明确授权Embedding、选源、重排和生成费用。`prepare-local-corpus.py`以SQLite mode=ro读取1255会话458885消息，按同一学员轮次/时间窗提取13224条历史候选案例(2-1 1677/3-1 10310/4-1 1237)，不读取媒体原件，替换参与人名称/手机号/邮箱/证件号/平台标识/链接。邻接提取不证明定向回复，规则脱敏也不保证未知实体全部识别。源ZIP与SQLite指纹一致。90份文档SHA通过，保留38份历史切片差异风险。

`live-rag-prepare.ts`从现有平面QA及只读快照生成独立清单：QA4029问题4160子块(排除101待核和3残留标识/URL)，指南45目录描述45块(排除1问题记录，无指南正文不编步骤)，90文档1773块，13224案例14247块。合计17388资料项、20225子块，父1200/子350/重叠50 Unicode codepoints。`live-rag-contract/store`独立四源快照、1024维pgvector，全部向量齐备才原子激活，旧管理表不动。QA/指南全业务，案例/文档只按可信businessLine过滤后检索，先授权再vector topK，BM25+vector RRF后统一rerank一次，非文本召回冒充向量。

`live-rag-index.ts`每批20文本，失败不隐式重试，恢复只取缺向量；供应商已计费但落库失败仍可能重复费用。已完成20225/20225真实向量并active，含probe共1012次Embedding、供应商已知token2475683；非人民币结算账单。数据和进度清单在ignored output，不能提交客户内容或凭据。

入口 `http://127.0.0.1:12089/` 为本地模拟学员试问：输入方是学员，AI以课程老师/教练直接回复，不给内部老师建议稿、不称呼提问者为老师。2026-11-12 22:50用户纠正后，选源/生成提示及页面说明已同步；模型表达角色不改变本地操作者或资料授权，不向学员披露内部销售策略、考核、教练备注或团队流转信息。提示约束不能替代生产资料ACL与业务审核。入口不替换原Studio/实际业务聊天，不发消息不回写画像。启动：

```sh
pnpm --dir scrm/runtime exec tsx --env-file="D:/project/tc-agent-runtime/.workbuddy/rag-local.env" src/live-rag-server.ts --start
```

宿主加载135条reply-policy，全部四源active后允许确认付费试问；GET /api/status 显示实际索引，POST /api/answer需same-origin、X-SCRM-LIVE:1、UUID Idempotency-Key及confirmModelCall=true。可选本地businessLine3-1/2-1/4-1不是生产授权，真实宿主仍应由tc-cloud提供上下文。每次返回text/selection/tools、vectorCandidates等实际SQL后计数、调用次数耗时与traceId；只返回生成用量不是全链总费用。100请求进程内幂等+单并发、取消超时无隐式重试；不得视为生产可扩展服务。

真实验收已包含QA和文档回复、四源同轮检索，以及一次REPLY_POLICY_BLOCKED422拦截。四源实问route1/embedding4/rerank1/generate1，约15秒，各源20向量候选；文档问约6.45秒。工程可试用不等于业务验收：引用材料仍可能有过时服务承诺，生成约束不能替代业务复核，复训等条件需确认；指南目前无完整正文，不能承诺完整点击步骤。55项仓储/HTTP/编排/禁词联合专项0skip与typecheck通过；原生产链、自动发送、异步Langfuse评价未启用。

### 复杂问题轻量增强（2026-11-12 23:29）

在同一12089链路的既有选源与生成系统提示中增加短约束，不增加模型阶段/检索轮次/自动重试：多诉求由模型在现有选源内识别，每源仍最多一次查询；生成逐项覆盖已有依据，缺条件单独澄清，多答案区分同义、互补、不同适用条件和不可消解冲突，A1/A2不作优先级，不平均冲突数值，不虚构主动核实/回访。没有新增可验证的结构化子问题规划器或事实核验模型，仍依赖检索证据和生成遵循提示。

`multi-rag-quality-benchmark.ts --run-paid`为显式付费合成证据AB/BA测试，不入向量库；最终16请求包含6对生成和2对选源：生成中位before2756.5ms/after2564ms，选源before2407ms/after2242.5ms。小样本未见明显增时，不代表提速或全链p95，更不是正式准确率。新旧均能处理条件与三诉求；增强冲突题不再承诺主动核实，但有一例仍虚构教务老师通知渠道，保留为质量缺陷。无正式业务评测集前不宣称复杂问题全面解决。46专项0skip/typecheck通过，原12089已重启加载，索引20225与禁词135不变。对照结果在ignored multi-answer-latency-benchmark.json。

### 自建500题诊断基线（2026-11-12夜间至11-13）

`live-rag-eval-prepare.ts`读取只读QA管理与active manifest生成固定500题：常规260、多答案60、多诉求80、情绪40、边界30、连续追问30；500问文本唯一，但多答案实际只10知识点改写，整体参考270不同知识点，与索引同源不是独立泛化评测。参考答案不传给被测模型，不能当现行政策gold。history题为手工合成前文，含人为组号，不等于自然多轮会话验收。

`live-rag-eval.ts --run-paid`通过同一个createLiveRagServer在回环临时端口运行，不新增答案引擎：可信宿主maxCalls=500/maxConcurrent=4，交互默认仍100/1；HTTP body不能修改限额。冻结题集、prompt、policy哈希与snapshot，每题逐条append、断点跳过已落盘；失败不自动重试。进程内幂等不解决“供应商已计费、结果尚未落盘时崩溃”的重费窗口；固定modelID不保证供应商内部版本不变。`live-rag-eval-integrity.ts`复核500唯一ID、题集实算hash与实际retrieval snapshot，无重复/缺题/漂移；不是只看退出码。

实际500题完成：398生成、65not_applicable、22MODEL_FAILED、1超时、14禁词拦截；HTTP200463不是463答对。398生成均partial(PARENT_BUDGET等警告，不是只答一半)。生成请求P50 13788ms、P95 17667ms为4并发此轮实测。22异常在rerank前、1生成或返回校验阶段，日志不足以认定provider根因。禁止在冻结答题期间边修边混算。

`live-rag-eval-review.ts --run-paid --single`对保存的答复独立请求质检，源与每条answer hash绑定，quotes必须是原答逐字内容；不是独立模型家族或人工业务确认，未拿完整检索证据，不能因与参考异文判事实错。首轮批量评审格式失败、后改单题与最多12引句，保留所有评审attempt；结果按唯一ID最新有效结果，失败/无效引文单列，不给伪准确率。`--partial`允许先评已完成部分，`--limit=n`显式小批诊断。第一次失败不得当原答错误，也不自动无限重试。

`live-rag-eval-report.ts`生成ignored self-eval-500-report.html/summary.json，与questions.json/results.jsonl/reviews.jsonl/freeze.json一并可复核。独立抽查发现业务问题误判闲聊、绝对化承诺、小店与橱窗实体混淆、已给history但生成不消费；报告附题号和原答引用，这些尚未在本轮修复。

### 11-13集中修复进展（未完成真实整批验收）

用户要求先集中修全部工程问题、只跑本地回归后统一付费，不能每修分支重跑模型。自然分支修复后的73题试测中断，仅14条落盘(12知识/2自然)；合并工程修复后统一consolidated-v2复测也因系统性route invalid_schema停止，165条落盘(151partial/6conversational/8MODEL_FAILED)，不能报500题通过。已确认停止consolidated-v2子进程，未自动恢复或重试。原500 baseline不变；v2错误未保存原响应，不能追认其字段根因。

集中落盘：无需知识生成短教练回应(空引用/无重排/仍禁词)；knowledge生成带近期历史；页面内存3轮、切业务线/新对话清空、不持久化；仅必要时qaQuery补指代，intentQueries最多3真实诉求；已有候选一次重排后按正词法命中保留不同诉求父块，不增加逐子问LLM，INTENT_EVIDENCE_GAP不代表语义证明。选源/生成提示保留实体与权益条件，不以历史承诺放行。stage/reason/retryable/httpStatus安全白名单错误分类，30s模型和15s阶段预算不拉长、不自动retry；单源可恢复超时允许有据partial，认证/撤权等致命错不吞掉。禁词仍422text:null，safeReply固定安全提示也过同策略，不能视正常答对；无额外模型改写。重放缓存逐次复验快照与原picked证据，撤权/同版本正文变更/复验异常返回409EVIDENCE_CHANGED不返旧文不重新生成。

v2中止后仅补本地协议兼容：qaQuery null/空白及intentQueries null/空数组等已知可选空值删作未提供；未知字段、必填缺失、字符串真假值、未知来源、过多查询仍拒。新增validationIssues仅规定字段名+错误类，未输出模型原文或未知键值。旧8错原因未证实；供应商可用性、资料时效、已知实体识别或承诺幻觉也不能靠本地测试宣称全解决。

最终联合本地248tests/0fail/0skip+runtime typecheck通过。最新补丁未重启到12089，生产未部署，真实整批效果待集中验收；不再追加付费测试。run参数支持--run=consolidated-v2独立输出；新run freeze包含题集实算hash/engineHash/model/prompt/policy，前后快照复核。原500题集同源与多答10知识点/人工上下文局限仍适用。

### 11-13早间补齐（仅不收费验证）

继续集中检查后修复两项：多诉求从各源已授权20候选形成的最多80pool中，在截到40条重排前为最多3诉求预留最高正BM25正文匹配，再按原融合顺序补满并保持硬上限；不再只在40条之后分父块。标题、denied和非法scope不用于预留，保留完整复验和一次rerank/gen。词法预留不等语义正确，不增加召回轮次，也无法恢复未召回或每源20以外的证据。

知识生成之前移除context.untrustedConversation与顶层recentMessages/subQuestions的同名重复传输，只发送一份，保持不可信历史与授权证据分离。路由提示补齐省略无用可选字段及reason/reasonCodes长度约束，不放宽未知字段或业务授权。先复现回归失败后修复，最终253专项0fail/0skip+typecheck通过。未调用收费模型，旧批测未恢复。

最新本地12089已启动，GETstatus返回200/readytrue/20225vectors/135rules/acceptedCalls0，会话控件存在；没有正式生产部署或整批真实验收。原500与v2/73题中断文件保持不变，旧8次routeinvalidschema原因仍未知。后续统一付费验证前必须固定全部改动，不以局部重测冒充整体质量通过。

### 指南原标题与原链接直接作答（11-13 09:09用户确认，优先于上文缺正文限制）

指南不必先抓取正文：命中适用指南后，以标题加原始链接作为可用答案，不因只有目录而拒答；不能编造点击步骤或假称读过链接正文。`live-rag-guide-links.ts`把本轮cited operation-guides的evidenceId与scope/snapshot/version/docID、原材料urls校验，只返回其原链接；未知/变更/issue条目fail-closed。不修改索引清单/向量，旧45已启用指南全部对应45原URL(另1issue保持排除)。原46条链接host为飞书子域34与企微网盘12。

模型仍禁止自造URL，引用指南证据后由server补原标题URL到text及answerLinks，最终整段过原135禁词，缓存重放重验原证据和链接；页面安全可点击anchor，统一eval宿主也注入同resolver。未外网请求/未抓正文/无额外模型阶段。HTTPS原域、无userinfo/端口，调用凭据不参与URL返回。293联合专项0fail0skip+tsc通过，45条真实映射本地校验通过。12089已加载并status200readyacceptedCalls0，无单项付费试问。原飞书/企微分享权限仍适用，未验证可匿名访问，不把权限问题说成已解决。

### 双角色统一核心整合（11-13，本地已加载，图片兼容及真实质量验收未完成）

`unified-reply.ts`从12089提取统一执行入口，12089和`unified-qa.ts`评测适配复用同一服务。Studio两个角色注册四个真实只读检索工具，网关以宿主系统标记选择`unified-reply-model.ts`，最终答复原样返回，外层maxSteps=1不二次生成。模型提示按agentId配置角色，身份不授予资料权限。流式返回是在核心完成后的协议适配，不宣称实时token。图片和文件当前明确拒绝、零调用，不静默丢弃或回退旧引擎；图片兼容仍未完成。旧qa.ts API/CLI保留兼容，尚未纳入本次统一入口。

QualityService已用统一执行器，engine/toolGradingScope公共契约标记旧课程工具评分不适用；页面列表、周结果筛选、Langfuse分类及通过判定同步，历史无标记结果保持旧口径，不把不适用写成0分或100分。评测仍含显式付费内容评审，尚未启动真实新批次。

验证：Runtime525项总/481通过/0失败/44真实数据库集成跳过；Studio真实Mastra双Agent generate/stream等7项适配测试通过，评测页9项MSW通过无未处理请求，Runtime和Playground类型检查通过。本次无收费模型、无索引重建、无生产部署或提交推送。

运行状态：用户手动备份后源dist与.workbuddy/output/studio-dist-backup共467文件SHA256全部匹配；保护拦截构建清理时未绕过，用户手动清空assets后正常构建成功(7737modules/428assets)。本地Studio已重启并显式沿用SCRM_QUALITY_DIR=D:/project/tc-agent-runtime/.workbuddy/local-runtime/quality；两个Agent实际API返回统一核心标识及4新检索工具，首页和入口资源均200。12089同核心已启动，status200/ready/20225向量/135规则/本次acceptedCalls0。原项目数据库仍在，batchJSON当前为0，不宣称恢复了历史批次；未改索引、无收费试问或评测。图片兼容、旧QA API/CLI迁移与完整真实质量验收仍未完成，不能将本地生效等同生产上线。

### 工作流注册与四源知识库展示（11-13午间，已在本地Studio生效并完成Edge只读验收）

用户优先要求工作流和知识库展示，批量评测故障排查暂停。`unified-reply-workflow.ts`注册`unified-four-source-reply`，两个Agent共享同一个工作流；3个真实节点为请求校验、统一核心执行、答复输出，不伪装内部检索为额外执行节点。运行必须显式confirmModelCall=true，角色不授予数据权限，节点retries=0，不另调模型重写答案。查看工作流不收费，手动运行仍会产生模型调用。

`unified-knowledge-status.ts`读取共享索引只返回统计，纯契约独立到`unified-knowledge-contract.ts`，浏览器不导入服务端配置/数据库代码。旧overview增加四源实时状态，移除“普通Agent仍使用旧链路”的过时提示。知识库主入口保留QA/指南/历史管理，增加4个来源卡片和快照信息；索引记录与管理库草稿、原始会话份数及教练人数严格分开，案例正文不在本页披露。真实索引QA4029记录4160块、案例13224记录14247块、指南45记录45块、业务文档90记录1773块，合计17388记录20225块及向量，全部active；此为只读核查，不重建向量。

验证：5项真实工作流合成执行/统计测试通过；知识库23项MSW全过，Runtime532总/488通过/0失败/44真实数据库测试跳过，两端typecheck通过。首次构建清理旧dist/assets429项触SAFE_DELETE_BULK_CONFIRM_REQUIRED停止，未绕过或换目录构建。用户手动备份到.workbuddy/output/studio-dist-backup-20261113-1220后核验432文件SHA全部一致，用户清空assets后正常构建成功(7738modules/428assets)，首页引用3资源齐全，bundle四源面板文案存在。12:31用户明确授权启动后已沿原项目评测目录启动本地Studio，预检ready且modelRequests0。Edge只读验收确认工作流列表与3节点流程图出现、运行历史0；知识库4来源卡全部active，真实计数与索引一致，原QA/指南管理仍在。未点Run或生成，不代表真实模型质量已验收。批测此前Edge点击13场景19轮未创建批次，QUALITY_UNAVAILABLE；旧课程快照不可用问题尚待后续处理，不能称批测已可用。此轮无付费模型调用、无索引写入、无提交部署。

### 面向用户正文隐藏内部引用编号（11-13）

共享出口`unified-reply.ts`在管线完成原始引用校验后，仅移除正文中与本轮已验证sources对应的`[s1]`至`[s4]`标记，引用编号、标题、版本和evidenceId仍在sources中。成功响应的`diagnostics.modelText`保存原始带标记模型文本，`unified-qa.ts`将其保留在评测诊断；该字段供研发追溯，不应拼入学员答复。正文text去标记后再拼原指南链接，最终整段执行相同禁词检查。非法引用仍在管线拒绝，不因展示清理放行；清理后空正文拒绝，跨标记形成禁词也拦截，失败响应不返回原始草稿。

此为后续新请求的展示处理，不重写旧200题CSV/JSONL及真实执行证据；也不改变知识事实或通过删词修正幻觉。126项相关专项全过，完整Runtime537项493通过/0失败/44真实数据库测试跳过，typecheck通过。未调用收费模型、未提交推送。实现时12083与12089均未运行，须下次获准启动后加载新规则，不宣称旧页面已更新。

### 选源协议与策略拦截修复（11-13下午，待统一真实验收）

`multi-rag-router.ts`仅将supplements缺省/null归一为空数组、完整合法单个补充来源对象转为单项数组；不猜query、不忽略未知键/来源或非空越权查询，仍以严格schema校验。提示明确空补充来源应输出[]。校验诊断新增受控path/expected/actual，只包含规定字段路径与类型，不含模型原文、未知键或值。原17次只记录supplements类型错误，不能追认为这些兼容形状，效果仍待真实验收。

135条字面策略的内容哈希和版本与原测试基线一致，未删除规则、放宽否定语境或自动删词。生成提示增加同次输出内检查和合规完整表述，不新增模型重写或自动重试。`ReplyPolicyError`区分model_output/generated_reply/final_reply/safe_notice；守卫仅投影当前策略真实ID，拒绝被污染版本、规则ID、阶段。共享错误仍422/text:null，独立policyViolation保留version/ruleIds/stage，不返回违规草稿；安全提示失败不覆盖原命中。unified-qa/QaError及QualityTurnResult保存受控策略诊断，重新读取批次仍保留，失败题不评分、不计成功。12089诊断区显示受控字段，不拼入学员正文。

验证：先4条新增失败复现，补纯解析及本机HTTP协议、策略防污染、评测持久化回归，最终Runtime544项/500通过/0失败/44真实数据库集成跳过，typecheck通过。调试页JS语法与安全投影验证通过，原200题结果不改。此轮未收费、未启动取消服务、未提交推送，旧26题未真实复测；不得把新增审计能力当作已解决所有内容误伤。规则调整须根据后续命中证据确认，危机题处理和事实质量也不由协议兼容自动解决。

## Studio中文知识状态与RAG试问

Studio导航和Knowledge页入口已中文化，`/knowledge`优先调用同进程`/internal/rag/v1/overview`，不是直接挂框架Knowledge页存储。404才回退框架原知识浏览；403/503显示服务不可用。框架的更多菜单等深层组件仍可能保留英文，本轮不宣称全Studio完整翻译。

本地`rag-studio-api.ts`读取固定研发scope（local-development/local-review/unpublished-v1）的PostgreSQL发布统计；已整理数量从本机治理摘要读取，只暴露数值，原QA、姓名、链接、连接串不随概览返回。不执行schema迁移、导入或发布。RAG库不可达返回503而不是伪造可用状态。当前研发scope中真实资料仍未入库/发布，页面可显示46指南/77QA已整理但published=0；不能以整理统计当作可回答依据。

试问需显式勾选付费确认，POST仅收question和confirmModelCall、X-SCRM-RAG与UUID幂等键；scope由后端固定，禁止跨域Origin和远程Host。复用已有RagRetrieval/createRagExecutor，授权空库不调用生成或Embedding，返回clarification。只返回答案和来源最小投影，不返回parentText/childId/私密URL；当前入口不启用链接发放。每进程单在途和最多100请求记录，幂等重放复验来源；重启后不承诺跨进程幂等或任务恢复，这是开发控制台而非生产运行协议。前端超时仅提示结果未知，不自动重试、不伪称服务器已取消。普通Agent聊天仍使用原链，真实业务入口的RAG切换需tc-cloud协作，不能把此研发页当作已上线。

## 本地知识管理（数据库草稿与版本）

`knowledge-contract.ts`、`knowledge-management.ts`新增专用scrm_rag内km_entries/km_revisions/km_audit，不迁移运行状态SQLite。原始导入payload与各次内容版本保留，审核和状态以审计追加。`knowledge-bootstrap.ts`显式导入已整理46指南+77问题为123草稿，幂等导入不覆盖新编辑；目前76条有原答1条空答，旧模型测试不作为知识。原Excel不回写，目录列表/详情/草稿及发布统计改用管理数据库，不再硬编码所有条目未发布。

本地same-origin API提供materials分页、`materials/:id/history`及POST edit/approve/publish/withdraw。请求只接显式schema字段，scope/actor由服务固定，编辑expectedRevision冲突409，保存新revision不会覆盖旧active。审核需人工确认适用范围、理由及待核项，空答不能审核；发布需再次确认将正式答案送百炼Embedding及费用，完成索引后才进入RagStore published集合；资料说明和内部思路不自动拼入QA答案。旧active需先撤回再发布新rev，不按最后修改自动切换。撤回后引用读取重验仍生效。

发布是显式按条操作，不自动审核真实QA。失败向量已落库的批次会复用；供应商已计费但结果/向量落库失败仍可能重复费用，不能保证exactly-once。进程内幂等键同请求单飞且失败也缓存，进程重启不保证跨进程幂等；再次点发布需重新确认。底层RAG和管理库分池提交失配会在edit/publish/withdraw协调真实active，恢复不覆盖当前新草稿；SQL长期不可用的失败审计仍可能无法写入。开发管理员固定studio-local，不是生产权限体系；本地操作不代表业务终版确认或生产启用。Studio试问允许已显式发布且shareApproved的指南原链接，URL由store拼装不交模型生成；普通Agent聊天和tc-cloud仍未默认切换。

已确认资料目录中存在课程QA/审核总表/高频QA等外链；浏览器可打开其中审核总表和课程QA，但尚未完整导出/导入正文，不把77当四表全部知识总量。新的外链必须保留版本/单元格来源，不选A1/A2/A3为终版。

## 安装与启动

从仓库根目录执行。使用项目声明的 pnpm 11.21.0；新增本地 v1 运行库使用 `node:sqlite`，当前验收环境为 Node.js 24.11.0（该模块仍有实验性提示）。旧 QA/Studio 的 Node.js 22.19+ 支持不代表新增 v1 已在所有 22.x 版本验收。

```sh
pnpm install --filter '@tongchong/scrm-runtime...' --filter '@internal/playground...' --ignore-scripts --frozen-lockfile
MASTRA_OFFLINE=1 pnpm turbo build --filter '@tongchong/scrm-runtime^...' --filter '@internal/playground'
pnpm --dir scrm/runtime studio
```

`studio` 同时启动 [Mastra Studio](http://127.0.0.1:12083) 和 [QA/课程 API](http://127.0.0.1:12082/health)。启动器使用 Node `process.execPath --import tsx`，从脚本位置解析路径，不依赖 Bash、`$PWD` 或终端目录，支持 Windows/macOS/Linux。命令保持前台运行，Ctrl+C 转发给自己的子进程并等待关闭，不 daemon/nohup。

评测 Trace 可选接入 [同宠 Langfuse](http://192.0.2.1:8080/ai-app/tc-langfuse)。已有可访问的 Langfuse 时，用 `pnpm --dir scrm/runtime studio:langfuse` 启用接入；启动器不会启动 Langfuse，也不要求其运行才可启动本地服务。

老师工作助手 v1 是独立的开发入口，不会随 Studio 自动启动：

```sh
pnpm --dir scrm/runtime v1-local
pnpm --dir scrm/runtime v1-local:status
pnpm --dir scrm/runtime v1-local:status --manual-help
```

执行 `v1-local` 即显式 opt-in：启动器为子进程设置 `SCRM_LOCAL_ASSISTANT_V1=1`，直接执行 TypeScript 入口仍须自行设置此开关。仅监听本机 `127.0.0.1:12085`，固定开发身份，不接受生产身份、Cookie、Authorization 或浏览器 Origin，不代表生产鉴权。默认数据目录为 `~/.local/state/scrm-agent-runtime/assistant-v1`，可通过服务端 `SCRM_ASSISTANT_RUN_DIR` 改为专用目录；相对路径以 runtime 目录解析。v1 的 quality 目录固定为该目录下的 `quality`，不继承 Studio 的 `SCRM_QUALITY_DIR`，不要人为把 Studio 的质量目录指向这里。Studio 和 v1 分别在两个前台终端运行，Ctrl+C 优雅关闭；10 秒仍未结束则退出并尝试释放自身锁。

`worker.lock` 以独占方式创建，保存 JSON `pid`、每次启动唯一的 `token` 和 `created`。释放时核对自身 token 和文件身份；重复启动、旧空锁、损坏锁及遗留锁一律拒绝启动，不自动移除 stale 锁，也不杀锁中 PID。`v1-local:status` 只读报告锁状态、PID 是否存活和创建时间，不读取密钥或请求模型，不输出 token/敏感配置，不修改数据库或锁。PID 可能复用，`not-running` 也不是安全解锁结论。

如强杀或断电遗留锁，请先运行 status。只有在交互终端执行 `--manual-help` 并人工确认旧 worker 已停止、没有其他实例启动、目录归属正确后，CLI 才显示人工处理说明；CLI 本身不提供 unlock，也不会删除任何遗留文件。旧空锁无法确定 PID，不确定时保留并继续人工核实。

本地 v1 当前仅支持老师助手的一段文本；创建 `POST /api/ai/v1/agents/teacher-assistant/runs`、读取 `GET /api/ai/v1/runs/{runId}`、取消 `POST /api/ai/v1/runs/{runId}/cancel`。创建要求 `Idempotency-Key`；正文为 `{ "input": { "type": "message", "parts": [{ "type": "text", "text": "你好" }] } }`。媒体、非空业务 context、真实消息引用、指定路由、话术草稿和 SSE 尚不可用，会显式拒绝；无持久聊天历史，不发送。结果超过协议 summary 长度时标失败，不截断冒充完整答案；来源未接时结果为 partial，不伪造事实/用量。启用 v1 Trace 需给该进程设置 `SCRM_LANGFUSE_ENABLED=1`，密钥仍只读仓库外私密配置。

侧边栏由单独 lingxi-ai 仓库提供，在其项目目录以开发环境 `VITE_LOCAL_RUNTIME=true` 启动固定 `127.0.0.1:5180`。开发代理只将老师助手的创建/查询/取消转发至12085；教师分身仍走12082旧问答。不要给 v1 新增 Cookie/Authorization 以冒充生产登录。页面支持状态、runId、traceId与取消，结果不明不自动重发。若创建回执丢失，使用原 `Idempotency-Key` 调用只读 `POST /api/ai/v1/agents/teacher-assistant/runs/lookup`（无请求体）找回 RunAck；该接口不创建运行、不调度模型，404 也不意味着可以安全自动重新生成。侧边栏提供“找回本次运行”和“恢复查询”，仅在当前页面实例保留原键/runId，不跨刷新持久化。v1 成功执行现在落库并返回真实模型路由、Prompt版本和累计Token；`MODEL_CALLS_QA_AGGREGATE` 表示一次QA生成汇总（可能含工具往返），不是逐个模型HTTP请求明细；精确子调用仍看Trace。缺少provider字段保留null；历史记录无元信息保持未知；执行抛错/被取消而没有返回元信息时也不能猜用量。代理只透白名单字段，展示传输与消耗不等于业务审核通过。

Java协作与真实身份接入见[接口协作清单](../docs/agent-api/v1/tc-cloud-cooperation.md)，所有新协作路径均为提案、未实现。

本地 Mastra 应用提供两个业务 Agent。「学员答疑助手」（`teacher-twin`）用老师的口吻和教学方式为学员起草答复。「老师工作助手」（`teacher-assistant`）帮老师查询课程和整理信息。两者可分别选择三个模型来源。依赖当前仓库 main@63c54474 的 `@mastra/core@1.82.0-alpha.0` 源码构建。职责、媒体边界与后续迁入见[两 Agent 说明](../docs/agent-roles.v0.1.md)。

## 公司背景

公司背景由[共用提示词模块](./prompts/company-context.v0.1.md)补充，两个Agent通过`src/agent-profiles.ts`统一组合并计算完整哈希。[资料整理与使用口径](../docs/company-context/README.md)区分业务介绍、历史报道、有限期授权与待确认数字；未新增资料检索或素材交付工具。

## 第1课教学Skill

第1课《定位定江山》已放入[课程技能目录](../course-skills/README.md)，两个Agent通过只读Workspace按需加载。`skill`读取教学流程，`skill_read`读取知识、准备单与资源清单，`skill_search`搜索技能内容；不向模型开放通用文件读写、命令、浏览器或账号操作工具。

可问「第一课橘猫账号四件套怎么做」「把第一课账号准备单给我」「旧号要不要立即删作品关橱窗」。问实际课表和当天作业继续查课程工具；问候和一般情绪回应不需要加载技能。

QA与Studio共用`src/course-skills.ts`。API角色列表与答复返回课程技能版本/内容哈希，技能调用使用`skillDataMode=local-course-skills`，课程查询继续使用`courseDataMode=local-scrm-snapshot`；两类来源分开。`usage`返回多步累计用量。每轮最多6步，仍受60秒和SDK重试0约束。

技能目录默认是应用同级`course-skills/skills`，服务端可用`SCRM_COURSE_SKILLS_ROOT`指定受信任目录；请求参数不能修改目录。修改技能后重启本地服务以加载最新内容。操作视频与头像/背景素材尚未关联，当前只提供文字指导、准备单和来源索引。


## 浏览器试聊

两个 Agent 均已接入课程工具，参见[课程快照与本地 API](../docs/course-tools.v0.1.md)。执行下方`studio`命令会在同一进程启动QA/课程API（12082）及Studio（12083），再在Studio选择任一业务Agent，可问“第1周周三上什么课、交什么作业”或“基础投放课要实际充值吗”。当前读取本地同步快照，不是实时SCRM数据；两个Agent均允许最多6步查询与回答，API只返回最后一步答复，并返回实际`toolCalls/toolResults/stepCount`。

从仓库根目录执行 `pnpm --filter @tongchong/scrm-runtime studio`，打开 [Mastra Studio](http://127.0.0.1:12083)。顶部 **Switch agent** 选择「学员答疑助手」或「老师工作助手」，底部 **provider/model** 下拉选择「公司百炼」下的Qwen/DeepSeek，或「个人 DeepSeek 直连」下的DeepSeek，再输入问题。

两个Agent各有独立Prompt；同一Agent切模型时保持Prompt不变。默认temperature=0.2、thinking=false、输出上限512Token、60秒截止，每次只请求所选来源，不自动备用。右侧Config可查看系统提示词，当前只读，修改需编辑对应提示词文件并重启。密钥只由服务端读取，浏览器不需要填写。通过私有Gateway使用原生选择器，隐藏没有配置的外部provider。

启动脚本设置MASTRA_OFFLINE=1，按当前源码仅关闭provider目录后台同步，不影响已配置模型的真实推理。源码workspace下Gateway目录同步会重写core/dist并触发开发服务重载；固定三条配置不需要自动刷新目录，避免试聊被重启中断。

Studio已配置每个Agent独立的进程内Memory，带入最近12条消息，支持追问；可以在服务运行期间重新打开会话，重启后清空，没有数据库持久化。跨模型独立比较请新建会话并发送相同问题/资料，避免历史回复影响下一模型。关闭标题生成、语义召回和观察记忆，不增加后台模型/embedding调用。现已接入脱敏持久化Trace与批量评测，见[功能运行说明](../docs/quality/v0.1/runtime.md)；知识库、Java业务工具及生产租户鉴权仍未接入，仅监听本机127.0.0.1。仓库外 `~/.local/state/scrm-agent-runtime/studio-requests.jsonl`（0600）只记Agent/来源/模型/Prompt哈希/Token/耗时和传输状态，不记问答或推理内容；传输成功不等于业务正确。


## 路由

| routeId                | 来源 / 账户            | 请求模型               |
| ---------------------- | ---------------------- | ---------------------- |
| `bailian-qwen-max`     | 公司百炼，北京         | `qwen3.8-max`          |
| `bailian-deepseek-pro` | 公司百炼，北京         | `deepseek-v4-pro-0813` |
| `deepseek-direct-pro`  | 个人 DeepSeek 官方直连 | `deepseek-v4-pro`      |

公司百炼为默认来源，覆盖全局普通文本默认路由建议；本项目没有自动引入 Packy/KIE。两家模型目录已真实查询，目录和推理是否可用分别记录。模型别名不保证各来源权重/版本完全相同，记录平台返回的 reportedModel，未提供则为 null。

路由配置集中在 [config.ts](./src/config.ts)。切换问答只指定 routeId；请求不能传任意 URL、密钥或 system 消息。默认不切备用，比较模式永不自动切换；明确传 fallbackRouteId 才允许一次跨来源备用，且仅在限流/网络/可恢复服务错误后启用。认证/参数错误不切备用。个人路由会消耗个人账户额度，不会因公司调用失败而默认使用。

## 凭据

公司 key 存在仓库外 `~/.config/scrm-agent-runtime/secrets.env`（0600）；个人 key 从 `~/.codex/skills/ai-relay/secrets.env` 仅读取 DEEPSEEK_API_KEY，不整份复制或执行 env 文件。配置文件须仅当前用户可读写，也可由服务端环境变量注入。日志/接口不返回密钥、认证 header 或 provider 原始错误。

非敏感路径/开关见 [.env.example](./.env.example)；代码默认值已可在本机运行，示例不会自动加载。修改部署环境时通过进程变量配置。

## 使用（从仓库根目录）

```bash
pnpm --filter @tongchong/scrm-runtime qa --routes
pnpm --filter @tongchong/scrm-runtime qa --agent teacher-assistant --reference "合成资料：示例学员已完成第2节" "这个学员现在学到哪里？"
pnpm --filter @tongchong/scrm-runtime qa --route bailian-qwen-max "什么是学习目标？"
pnpm --filter @tongchong/scrm-runtime qa --route deepseek-direct-pro --reference "示例课程有8节" "课程有几节？"
pnpm --filter @tongchong/scrm-runtime compare
pnpm --filter @tongchong/scrm-runtime dev
```

qa --fallback deepseek-direct-pro 是显式备用选项，比较时不使用它。qa --thinking 开启模型思考，默认关闭；不同模式的质量和时延应分开评估。--tokens 限制最大输出，默认512、硬上限2048；超过输出上限而截断的答案返回错误，不当成完整候选。

两个Agent每条路由为工具闭环最多6步/6次模型请求；模型请求失败后终止该来源，不将查询步骤额度用于失败重试。整个问答默认60秒截止；SDK重试显式设0，并由传输层请求计数保护。没有后台队列自动续跑，备用仍需显式指定并受同一截止时间限制。

API 仅监听 `127.0.0.1:12082`。`studio`命令同时启动API与12083的Studio，共享单进程观测存储；使用Studio时不要另启`dev`。`dev`保留为仅运行QA API的选项。当前为本地原型。健康检查不调用模型，不代表模型可用。

```bash
curl http://127.0.0.1:12082/health
curl http://127.0.0.1:12082/local/qa/v1/routes
curl http://127.0.0.1:12082/local/qa/v1/answer -H 'Content-Type: application/json' -d '{"routeId":"bailian-qwen-max","question":"这门课有几节？","referenceText":"合成资料：示例课程有8节。"}'
```

POST支持agentId（默认teacher-twin）、question、referenceText、history（仅user/assistant）、routeId、可选fallbackRouteId、thinking、temperature、maxOutputTokens、timeoutMs。返回agentId、audience、answer、路由/来源、模型、对应Prompt版本/哈希、用量、耗时和attempts；现另有toolCalls、toolResults和stepCount。数字分身另返回 replyMessages 文本草稿和下述单轮自检结果。GET /local/qa/v1/agents提供两个角色的元信息。参考资料来自请求，两个Agent还可查本地课程快照并按需读取课程Skill资料。

### 学员答疑单轮 Agent Loop

本机 QA HTTP 和 `qa` CLI 的 `teacher-twin` 在同一次最终生成中返回以下字段。工具查询沿用最多 6 步的预算，最后一步留给最终输出。

| 字段 | 含义 |
| --- | --- |
| `replyMessages` | 学员可见的文本草稿。原有 `answer` 为这些消息拼接后的文本。 |
| `selfCheck` | 本轮自评，包含 5 项 0–2 分、引用来源、缺失事实和一句说明。输出解析失败时为 `null`。 |
| `memoryCandidates` | 明确自述的候选记忆，带本轮原文摘录。允许 `device.os` 和 `learning.goal`，没有候选时为 `[]`。 |
| `outcome` / `review` | Runtime 校验后的处理结果。草稿可以供老师查看，缺依据或校验失败时清空草稿并返回 `teacher_review_required`。自评分只用于观察。 |

`searchLearnerMemory({query})` 目前返回 `{status:"not_connected",memories:[]}`，无需先查空记忆即可回答一般问题。候选仅回传，当前无记忆存储、老师待办或企微发送接口。真实模型和传输失败仍按 QA HTTP 错误协议返回。

新增检索可以在服务端通过 `createQaServer(undefined, { learnerTools })` 注入 Mastra tools，与已有课程工具共享调用预算。历史对话案例、班主任精选 QA 和课程切片可各用一个只读工具。工具返回 `{fragments:[{id,text,...}]}`，Runtime 为实际送入模型的每个非空结果分配本轮 sourceId。RAG 切片各自有 sourceId。自检引用这些 ID，API 的 evidenceSources 可通过 toolCallId 和 fragmentIndex 定位原始结果。失败、空查和未送达模型的结果不分配 ID。工具名要唯一，`question`、`referenceText`、`history` 和内置工具名保留。切片与请求参考文本不能证明当前学员的个人作业、订单或权限。接真实业务接口时由服务端绑定学员身份及来源校验。

公司中台同步 `/answer`、原生 Studio 聊天和既有批量评测继续使用各自原有输出。新版单轮 QA 的提示词来自 [teacher-twin-qa-loop.v0.9.md](./prompts/teacher-twin-qa-loop.v0.9.md)，版本与哈希可从 `/local/qa/v1/agents` 和答复读取。

API 不接受浏览器 Origin，未开放 CORS；容量上限2个并发、正文上限96KiB。已有本地课程只读tools；仍没有生产身份/租户鉴权、真实Java业务工具、通用持久化任务/记忆或发送能力；Trace与评测批次现已持久化，不能直接发布为生产入口。多轮 history 由调用方显式传入，不读取其他会话。

## 系统提示词与评测

学员答疑助手使用 [`teacher-twin.v0.9.md`](./prompts/teacher-twin.v0.9.md)，运行版本为 `teacher-twin-v0.9-plan-catalog`。老师工作助手使用 [`teacher-assistant.v0.2.md`](./prompts/teacher-assistant.v0.2.md)，运行版本为 `teacher-assistant-v0.6-plan-catalog`。运行时组合对应的课程、标准权益和 Skill 规则，`GET /local/qa/v1/agents` 返回实际 Prompt 版本与哈希。

从仓库根目录运行 `pnpm --dir scrm/runtime typecheck` 和 `pnpm --dir scrm/runtime test`。回归测试使用本机 HTTP、原生存储和固定模型响应。


来源：[百炼 OpenAI兼容](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope)、[百炼 DeepSeek](https://help.aliyun.com/zh/model-studio/deepseek-api)、[DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)、[Mastra本地开发](../../DEVELOPMENT.md)。

## 图片输入（2026-11-04）

两个老师Agent可通过公司Qwen接收本地PNG/JPEG/WebP，支持多轮历史图片。Studio沿用附件按钮，CLI支持`--image`，QA新增`images`；DeepSeek V4-Pro明确拒收图片。格式/容量/错误、Prompt版本与实测限制见[图片接入与选型](../docs/image-input.v0.1.md)。
