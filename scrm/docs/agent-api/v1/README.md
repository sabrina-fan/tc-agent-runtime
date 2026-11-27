# 两个Agent的独立AI接口 v1

2026-11-02，Asia/Shanghai。状态：**接口设计与静态验证，不代表接口已经实现或部署**。

本版按用户最新边界定义：**AI Runtime拥有AI接口与编排，Java提供底层业务能力。** 旧Java AI流程、DTO、意图标签、评分阈值及AI任务结构不作为本版约束。请求可以复用现有登录和网关；由谁转发HTTP不改变AI协议的归属。

2026-11-11 增补首批同步检索和 Agent 答复接口，使用固定服务 Token。字段已纳入同一 OpenAPI，部署与验收见 [AI 中台首批方案](../../ai-platform-first-release.v0.1.md)。下文说明异步 Run 契约。

## 两个核心入口

| Agent | 创建运行 | 入参重点 | 最终出参 |
| --- | --- | --- | --- |
| 老师数字分身 | `POST /api/ai/v1/agents/teacher-twin/runs` | 学员/会话/课程引用、本轮文本或媒体/真实消息ID、候选方案数 | 学员可见的有序多消息候选，文字/图片/视频/文件/链接，事项覆盖及必要澄清 |
| 老师AI助手 | `POST /api/ai/v1/agents/teacher-assistant/runs` | 老师的问题，按需要提供学员/课程/会话引用 | 老师可读的摘要、事实、观察、信息缺口与建议；明确要求时另外生成学员话术引用 |

两个接口统一创建Run：新请求返回202及runId/threadId；用GET或SSE取得结果。AI执行成功、需要澄清、需要老师处理、实际发出和送达分别表达。

字段、必填、类型、枚举及错误以[openapi.json](./openapi.json)为唯一真源；本文只解释语义。[数字分身](./01-teacher-twin.md)、[老师助手](./02-teacher-assistant.md)、[运行与工具边界](./03-runtime-and-tools.md)提供调用说明。完整请求/响应在[examples](./examples/teacher-twin.request.json)，验证范围在[verification/report.json](./verification/report.json)。

## API入参保持简单

调用方只需提供：

- **这轮是什么内容**：老师提供的文本/已登记附件，或者业务会话中已存在的消息ID。
- **针对谁、哪门课、哪段会话**：context中的引用。数字分身要求studentId；助手的一般课程问题可以不传学员。
- **可选偏好**：数字分身生成1或3套、允许的消息类型；助手简洁/详细；测试时选已配置且有权限的模型路由。

不要求调用方生成intentTagName、qaItems、knowledgeBaseName、confidence、Java AI taskId或固定工作流。不得传API key、baseURL、systemPrompt或自报租户/老师身份来覆盖服务端身份。

Runtime自己读取历史与未决事项，查询Java业务事实，做知识/素材检索、媒体理解、模型路由、生成与评审。Java每次业务调用仍校验真实权限、对象归属与资源权益。

## 返回值分三层

1. **运行外壳**：runId、threadId、执行status、当前context、时间与错误。
2. **业务结果**：数字分身是candidate/messages；助手是answer/facts/unknowns等。两个受众不可混用。
3. **来源与运行元信息**：证据ID/版本、资源元数据、实际模型/路由、Prompt/工作流版本、用量及警告。没有密钥、完整Prompt、原始异常或隐藏推理。

这些是AI服务构造的HTTP结果，不是把模型生成的JSON原样外传。身份、run状态、引用真伪、版本、hash、路由实绩和发送记录由服务端产生。

## 最小共同规则

- 请求通过Bearer身份解析tenant/actor并校验context引用。context是待校验的对象引用，不是授权声明；线程和运行只能在当前权限范围读取。
- threadId是AI会话ID，不是企微conversationId。数字分身线程绑定学员与业务会话；助手绑定当前老师和已选上下文。切换选中学员/会话新建线程，旧thread携带冲突context返回409，不能混用历史。
- 首期默认只生成/查询。生成接口不发送；实际发送由独立AI执行接口引用选定的方案和版本，再调用Java工具。助手默认只读。
- candidateCount表示互斥备选数，messages才是单套方案的发送顺序。正常完整结果严格满足请求数；质检淘汰或证据不足造成不足时必须显式partial/human_required，不能冒充完整成功、复制或填空。
- 入站图/视频理解与出站素材选择是两种能力。没有识别能力/内容证据不能假称看过；能输出video资源引用不代表模型能理解输入视频。
- 数值质量分可内部校准，但不作为对外发送授权。此协议使用有定位依据的检查结论；业务发送还要再验权限、新鲜度与资源状态。

## 辅助接口由AI Runtime定义

| 路径 | 用途 |
| --- | --- |
| `GET /api/ai/v1/runs/{runId}` | 权威执行快照及最终结果 |
| `GET /api/ai/v1/runs/{runId}/events` | 有序SSE事件，支持Last-Event-ID |
| `POST /api/ai/v1/runs/{runId}/cancel` | 取消生成/查询，不撤回已发生的发送 |
| `POST /api/ai/v1/runs/{runId}/candidates/{candidateId}/revisions` | 编辑方案、重新检查、产生新版本 |
| `POST /api/ai/v1/runs/{runId}/deliveries` | 执行已选数字分身方案 |
| `GET /api/ai/v1/deliveries/{deliveryId}` | 逐消息发送记录 |
| `POST /api/ai/v1/deliveries/{deliveryId}/cancel` | 停止未发送部分；在途结果仍需对账 |
| `POST /api/ai/v1/runs/{runId}/resources/{resourceId}/preview` | 获取本轮已授权资源的短效UI预览 |

## 设计与实现分开验收

当前仅完成协议和构造样例的静态核对，不证明已接真实业务、模型语义质量、租户隔离、恢复、SSE重连或媒体发送。后续先实现两个创建/结果接口与Java只读工具，再接预览/编辑和逐条发送。无需迁移旧Java AI架构。

本版取代旧architecture/v0.1关于“Java定义AI入口/任务”的设计选择，以及reply-redesign/v0.2中依赖旧AI链路的接口边界。历史代码评估保留为复用业务能力的参考，不是新协议限制。
