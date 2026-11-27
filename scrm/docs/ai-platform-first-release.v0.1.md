# 同宠 AI 中台首批接口与部署方案

2026-11-11，Asia/Shanghai。字段和类型以 [OpenAPI v1](./agent-api/v1/openapi.json) 为准，发布及验收状态见 [项目状态](../../PROJECT_STATUS.md)。

## 发布范围

首批发布包含 2-1 知识检索、学员答疑助手 `teacher-twin`、老师工作助手 `teacher-assistant`、历史案例问答 `ai-2-1`。三个 Agent 复用已有 QA 运行器，首批交付同步文本答复和草稿。现有异步 `/runs` 契约继续用于后续正式工作流。

| 首批接口 | 调用用途 | 权限 |
| --- | --- | --- |
| `POST /api/ai/v1/knowledge/2-1/search` | 检索 2-1 历史证据 | `rag:2-1:search` |
| `POST /api/ai/v1/agents/teacher-twin/answer` | 起草面向学员的回复 | `agent:teacher-twin:answer` |
| `POST /api/ai/v1/agents/teacher-assistant/answer` | 生成老师可见的建议 | `agent:teacher-assistant:answer` |
| `POST /api/ai/v1/agents/ai-2-1/answer` | 检索历史案例后形成老师可见的建议 | `agent:ai-2-1:answer` |

`/history` 由应用侧独立改版、部署和验收。应用后端后续可以使用检索接口，拿来源引用去有权限的服务查原会话。首批中台验收直接调用 API。Studio、评测管理、原会话和媒体浏览由各自的内部入口提供，首批网关仅放行表中的能力。

## 固定 Bearer Token

- 公司内网 HTTPS，调用方后端使用 `Authorization: Bearer <固定服务 Token>`。同一个 SCRM 后端 Token 可覆盖首批四个入口。按环境和调用服务分别发放。以后 `/history` 应用可领自己的 Token，按需给 `rag:2-1:search` 权限。
- Runtime 校验 Token，再校验路由所需权限，之后才读取业务请求体、查库或调用模型。生成至少 32 字节随机值，服务端从公司密钥配置加载凭据和服务权限映射，使用恒定时间比较。缺失配置时发布入口关闭。轮换时短期同时接收旧值和新值，调用方切换验证后撤掉旧值。
- Token 只代表调用服务。Java 先核验老师身份、学员归属和可提供的上下文，再代为调用中台。历史案例检索权限也由应用后端核验。请求体中的内容和自报身份头均不能赋权。Token 存在调用方后端，禁止放进前端包、URL、Git、日志或 Trace。
- 无 Token、错误 Token 或格式错误返回 `401 UNAUTHENTICATED` 和 `WWW-Authenticate: Bearer`。有效 Token 缺权限返回 `403 FORBIDDEN`。后续可替换为短时服务凭据或用户委托，保留接口路径和业务字段。

## 2-1 检索契约

请求 JSON：

```json
{
  "question": "三天试听课的直播入口一般什么时候发？",
  "topK": 5
}
```

`question` 必填，去除首尾空白后为 1–4,000 字符。`topK` 可选，整数 1–10，默认 5。知识库、版本、模型和排序策略由服务端配置。请求拒绝未知字段，正文上限 32 KiB。

成功响应示例：

```json
{
  "requestId": "req_demo_search",
  "knowledgeVersion": "2-1-trial-demo-v1",
  "retrievalVersion": "trial-answer-v1",
  "results": [
    {
      "rank": 1,
      "excerpt": "这次试听的直播入口会在开课前发给学员。",
      "sourceRef": {
        "knowledgeVersion": "2-1-trial-demo-v1",
        "caseId": "case_demo_01",
        "fragmentId": "fragment_demo_01"
      }
    }
  ]
}
```

- 返回最多 `topK` 个允许提供的片段，按实际相关性从高到低排列，`rank` 从 1 连续编号。`excerpt` 是经脱敏、最多 1,000 字符的历史证据文本。无可返回结果时 HTTP 200，`results: []`。索引或上游异常按错误返回。
- `sourceRef` 由服务端产生，三个字段共同定位片段。所有命中引用使用同一响应的 `knowledgeVersion`。来源引用只用于定位，查看完整会话须重新校验权限。首批响应只包含脱敏片段和引用，省略企微账号、学员姓名、原始消息 ID、媒体地址及完整会话。
- 复用现有 BM25 和向量混合检索，以 `trial-answer-v1` 为首批排序配置。对使用外部重排的情况沿用公司模型路由，调用失败按现有策略回退，并在 Trace 中记录实际分支。`retrievalVersion` 标识本次使用的策略版本。历史答复仅提供证据，当期排课、个人权益和承诺以 SCRM 业务查询为准。
- 检索 API 和 `ai-2-1` 工具调用共用同一套受控检索函数、知识版本和脱敏输出。先独立核对搜索结果，再验证生成引用只来自本轮实际命中。应用展示证据和 Agent 回答使用各自的测试用例。

## 三个 Agent 的首批调用

按 URL 选择 Agent。请求包含必填 `question`，可选 `referenceText`（最多 12,000 字符）和 `history`（最多 12 条，每条为 `{role, content}`，角色仅 `user` 或 `assistant`）。问题、参考资料和历史正文合计最多 24,000 字符，正文上限 256 KiB。调用方每次只提交已经授权的本轮上下文。首批模型、Prompt 和参数由服务端设置。

```json
{
  "question": "帮我向学员解释如何找到剪映的导出入口。",
  "referenceText": "学员使用手机剪映。"
}
```

```json
{
  "requestId": "req_demo_answer",
  "agentId": "teacher-twin",
  "audience": "learner",
  "outcome": "answered",
  "answer": "编辑完成后，点右上角的「导出」。",
  "replyMessages": ["编辑完成后，点右上角的「导出」。"],
  "sources": [],
  "promptVersion": "teacher-twin-demo-v1",
  "model": "qwen3.8-max"
}
```

- `teacher-twin` 输出 `learner` 受众和按顺序排列的文本草稿。`teacher-assistant`、`ai-2-1` 输出 `teacher` 受众，`replyMessages` 为空数组。业务证据不足返回 `outcome: insufficient_evidence` 和可读的缺口说明，`replyMessages` 为空。
- `ai-2-1` 首步检索。`answered` 至少有一个来自实际检索结果且允许返回的 `sources` 引用。证据不足时 `sources` 为空。老师 Agent 可使用课程快照、标准套餐条款及授权参考资料。老师 Agent 的 `sources` 首批为空，真实学员权益与正式排课需由 Java 提供。
- 现有 QA 有图片、调参和模型选择能力。首批同步契约以文字草稿联调为范围，图片及正式异步 Run 可沿原接口路线另行接入。所有答复由适配层组装，内部工具原始载荷、提示词正文和模型异常详情留在服务端。

## 通用响应和调用预算

所有响应带服务端生成的 `X-Request-Id`。成功 JSON 中的 `requestId` 与之相同。错误 JSON 沿用 v1 `{code, message, retryable}`，可带 `fieldErrors`。`429`、`502`、`503`、`504` 标记 `retryable: true`，其余标记 `false`。受保护响应使用 `Cache-Control: no-store`。

| HTTP | 错误码 | 含义 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | JSON、参数类型或范围错误 |
| 401 / 403 | `UNAUTHENTICATED` / `FORBIDDEN` | 服务身份无效 / 缺少能力权限 |
| 404 | `AGENT_NOT_FOUND` | Agent 不在首批列表 |
| 413 / 415 | `BODY_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | 正文超过限制 / 需要 JSON |
| 429 | `RATE_LIMITED` | 达到并发或速率限制，带 `Retry-After` |
| 500 / 502 | `INTERNAL_ERROR` / `UPSTREAM_ERROR` | 服务内部错误 / 上游依赖错误 |
| 503 / 504 | `NOT_READY` / `DEADLINE_EXCEEDED` | 所需能力未就绪 / 超过截止时间 |

测试环境从检索和生成各最多 2 个在途请求起步，同一生成入口覆盖三个 Agent。检索截止时间先设 12 秒，生成 60 秒，Java 与反代等待时间略大于服务端截止时间。客户端按错误码展示状态，首期同步生成由调用方按需重新发起；请求 ID 用于关联日志和 Trace。

## 公司测试环境部署步骤

1. **固化发布内容。** 从公司 GitLab 已核对的 `5bec609e` 创建首批发布分支。择取 2-1 工作树的检索和 Agent 所需改动，复用 QA 运行器和公司模型路由，补 Bearer 鉴权、输入校验、响应投影、接口级 readiness 和来源校验。单独记录 Git SHA、三个 Prompt 版本、Skill/课程快照版本、检索策略和知识包校验和。以生成和检索 API 为服务入口，避免为启动业务 API 构建 Studio 页面。
2. **准备知识和凭据。** 将 `corpus.json`、`index.json`、`vectors.db` 和检索所需文档目录按同一版本部署到私有数据目录，设置 `SCRM_RAW_CHAT_DIR`。当前 3,025 条、约 338 MB 的库是已验证的本机候选，发布前确认语料范围并生成脱敏服务包，校验版本、向量条数和检索回归。原会话、媒体、向量库文件和凭据存放在 Git 之外。查询缓存如需落盘，使用独立受限目录。按首批需要配置公司百炼凭据、`SCRM_COURSE_SNAPSHOT_FILE`、`SCRM_QUALITY_DIR` 及 Langfuse 测试项目。
3. **构建和启动。** 首批通过公司 SSH 上传固定提交的源码包，用 [Dockerfile](../runtime/platform.Dockerfile) 在 Linux x86_64 构建。单独容器使用回环监听 `127.0.0.1:12082`，首轮通过 SSH 端口转发联调。后续由内网 HTTPS 网关转发四个授权路径。起始资源预算为 Runtime **2–4 GB 可用内存、20 GB 可用 SSD**。Langfuse 与媒体的资源另计，最终容量按实测确定。
4. **验收、切流和回滚。** 启动时核对快照、向量模型与维度、索引条数，预热检索。先让 Java 测试调用，校验模型和 Trace 读回，达到下表后开放给试用老师。保留上一版应用和知识包。出现索引不匹配、权限回归或核心答疑不可用时，撤掉本次网关路由，恢复上一次已验收的代码与数据组合，再重跑健康和接口冒烟。

现有检索会在知识目录写 embedding 缓存。发布实现需验证 LibSQL 文件及其运行目录在 Linux 上的读写与备份行为。当前 Langfuse 连接器只接受回环地址，公司环境若使用集中式实例，先完成内网受信地址接入及读回验证。

| 验收项 | 通过条件 |
| --- | --- |
| 共同鉴权 | 四个入口均验证缺 Token、错 Token 和正确 Token。只给检索权限的 Token 可搜案例，调用三个 Agent 均返回 403。无权限请求不触发查库或模型 |
| 2-1 检索 | 校验知识版本、条数、`topK`、空结果、异常状态和来源可回查。用既有改写集和新增留出题复核相关性及脱敏结果 |
| 三个 Agent | 同一受控部署分别测学员草稿、老师答疑和 2-1 来源问答。检查受众、证据不足分支、引用真实和模型超时。老师复核答复可用性 |
| 运行与观测 | 检查冷启动、预热 RSS、并发耗时、429 与恢复。Langfuse 按用例读回模型、Prompt、Skill、课程或知识版本、答复、用量、分数和错误。评测数据按授权脱敏 |
| 部署边界 | 网关只开放首批接口。Java 校验当前老师与学员权限，模型只接收允许的上下文。应用与知识版本能按记录独立回滚到匹配版本 |

首批只交付生成草稿和检索。企微发送、持久会话与 Run、正式业务事件、长期记忆和画像沿后续设计推进。
