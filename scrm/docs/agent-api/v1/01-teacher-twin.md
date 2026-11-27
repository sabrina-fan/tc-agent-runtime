# 老师数字分身：入参与出参

入口：`POST /api/ai/v1/agents/teacher-twin/runs`。作用是生成学员可见的完整回复方案，解决课程咨询、方法不会、操作卡点、情绪回应等场景。只生成，不在这个接口里发送。

## 入参

```json
{
  "context": {
    "studentId": "stu_demo_001",
    "courseId": "course_demo_01",
    "conversationRef": {"channel":"wecom","conversationId":"conv_demo_01"}
  },
  "input": {
    "type":"message",
    "parts":[
      {"type":"text","text":"文字卡片法我还是不会，试了几次有点想放弃。"},
      {"type":"image","resourceRef":{"resourceId":"incoming_screen_01","version":"1"}}
    ]
  },
  "options": {
    "candidateCount":1,
    "allowedMessageTypes":["text","image","video","link"],
    "modelRouteId":"bailian-qwen-max"
  }
}
```

以上均为构造ID/资料。实际HTTP需Bearer及Idempotency-Key。threadId首次可省略，由AI服务创建；继续提问传返回的threadId及相同context。语言默认zh-CN，时区默认Asia/Shanghai，当前时间由服务端给出。

另一种输入是`{"type":"conversation_messages","messageIds":["msg_demo_81","msg_demo_82"]}`，此时context必须有conversationRef；Runtime通过业务工具取出对应真实消息并校验学员/会话归属，不信任任意消息ID。完整样例见[消息引用请求](./examples/teacher-twin.events.request.json)。

`input.parts`允许text/image/video/audio/file。媒体必须先有资源引用；不在AI请求里传Base64、临时签名URL或企微宝参数。老师手动粘贴的文字/截图属于本轮观察，不等于已核实的订单/进度/政策。

| 字段 | 必要性与责任 |
| --- | --- |
| context.studentId | 必填；服务端和Java工具核验老师是否能服务该学员 |
| courseId/enrollmentId | 按问题提供；缺少且无法唯一确定时，返回澄清，不能猜课程/营期 |
| conversationRef | 有业务聊天或消息引用时提供；从业务工具读取历史、可见范围、输入版本与目标 |
| input | 必填；一个本轮内容对象，或者一批真实消息ID，不要求前端做意图识别 |
| candidateCount | 默认1；可设3。三套互为备选，每套都要完整回应本轮问题 |
| allowedMessageTypes | 可选能力偏好，不是发送授权；无法在允许类型内安全回复时明确缺口 |
| modelRouteId | 可选；仅已登记且获授权的路由。默认按AI服务策略，不自动用个人账户掩盖公司来源失败 |

## 出参

创建返回202的RunAck，再通过GET/SSE获取完整结果。[完整运行响应](./examples/teacher-twin.response.json)包含外壳和元信息，核心结构是：

```text
result
  audience: student
  outcome: reply / clarification / partial / human_required / no_reply
  candidateCounts: requested、generated、returned
  issues: 本轮需要回应的事项
  candidates[]
    candidateId、planRevision、planHash
    messages[]
      text: messageId、text、evidenceIds
      image/video/file/link: messageId、resourceRef、deliveryMode、evidenceIds
    coverage: 各事项如何回应、对应哪些消息
    review: passed / teacher_review_required及可定位检查项
  missingInformation、handoffSuggestion
  sources、resources
```

一套方案可为：短句回应挫败 → 示例图片 → 教学视频 → 一步操作指导。messages数组顺序就是顺序；图片/视频是独立消息，不是正文里一个URL，也不等于生成新的图片或视频。

资源在返回方案前由Runtime工具确认可用交付方式，`deliveryMode=native/controlled_link`进入方案摘要。只有受控播放页允许外发的素材，不能被改成裸视频。资源临时地址在预览/发送时另行解析，不进入模型输出和planHash；交付方式变化需产生新方案版本。

## 数量与缺信息语义

- `requested`来自服务端接收的请求，`generated`是通过原始结构校验的数量，`returned`是保留的可展示方案数。
- 完整reply/clarification必须requested=generated=returned，且等于请求的1/3。生成数量错误是协议失败，不截断、复制或填空。
- 若三套生成后只有两套可用，返回outcome=partial及CANDIDATES_REDUCED等警告。若没有安全可用方案，返回human_required及理由，不展示不合格内容。
- 无课表/方法证据时，合适的澄清可以是一套可用方案，但coverage是clarification，不把追问当作问题已经解决。
- no_reply用于本轮确无回复必要等受控场景，可为0候选；请求并不强迫Agent对每个事件说话。

## 哪些内容可以发给学员

仅选定候选中的messages可交给发送适配器。issues、coverage、review、sources、meta和handoffSuggestion均是老师/服务端信息，不能把整个result序列化后发给学员。answered仅表示方案已作答，不表示学员已理解或问题已实际解决。

生成后的发送使用[独立执行协议](./03-runtime-and-tools.md)，绑定候选ID、版本、hash及inputRevision；助手或模型的一句“发出去”不能替代权限和模式校验。

## 平台同步完整单轮（2026-11-21，本地未提交未部署）

现有 `POST /api/ai/v1/agents/{agentId}/answer` 保留legacy输入；`teacher-twin`与`teacher-assistant`可用新字段`turn`提交完整`learnerTurn`。本节不是上述异步`/runs`提案，也不是下方本机`/replay-runs`路由。平台继续使用既有服务Bearer认证和角色scope；候选统一核心须显式启用，生产启动门禁不变，不新增员工票据。

- `turn`包含`agentId/businessLine/currentTime/context/history/question.messages`，消息结构与下方回放一致，但角色可选两个老师Agent，且`agentId`必须等于路径；省略时默认`teacher-twin`，故助手路径需显式指定。不能混入旧`question/history/images/conversation/referenceText`。
- 外层`context:{wmId,staffUserid,conversationId}`可与`turn`组合，仅作为可信宿主解析引用；三项须分别匹配`turn.context.student.id/teacher.id/conversation.id`。正文不能自授租户、操作者、个人权益或资料权限。
- 现有`conversation:{binding,businessLine,mode,anchorMsgId?,targetCustomerUserid?,structuredTurn?}`可与外层`context`组合。单聊须`context.wmId===binding.externalUserid`且员工一致；群聊必须显式`targetCustomerUserid===context.wmId`、`context.conversationId===binding.chatId`且员工一致；读到的目标也须相符。`mode:'manual'`默认要求手工`question`；`latest_customer`要求锚点并省略手工问题。不得混入非空旧历史、图片或参考资料。
- `conversation.structuredTurn:true`选择结构化输出；默认`false`保留旧兼容。只保留授权锚点窗口内完整消息，不再二次裁成6条/850字符；`conversation.archiveWindow`为`{pageSize:40,scope:'authorized-anchor-window',completeArchive:false}`，不代表全量历史。
- 存档图片/视频仅当候选字段`mediaStatus:'READY'`且`mediaUrl`通过既有COS白名单才桥接原件；`replyToMessageId`仅同名透传。三个字段均尚无tc-cloud真实响应实证，不能宣称服务已支持。ASR仅复用现成成功转写，不重复调用。

结构化成功复用`status/reply/selfCheck/longTermMemory/reviewDisposition/automaticSendAllowed`语义，`reply`内保留`outcome/reason/messages`；另有平台`requestId/agentId/audience`、审核展示`answer`、真实候选`candidateText`及有序`replyMessages:string[]`，两个角色均可返回候选。候选不是发送授权，顶层与审核内`automaticSendAllowed`恒为`false`。失败一律平台错误信封，不暴露raw核心诊断，不能套用本机回放的failed/rejected信封。OpenAPI分别定义`PlatformLearnerTurnInput/PlatformTurnAnswerResponse`，不直接把ReplayTurn当平台契约。

当前server仍为`9ec`，新功能未提交未部署；真实metadata可能仍有legacy text-only标记，主线程待修。本轮0付费调用，1071为既有本地基线，当前完整回归pending，不新增通过数；没有真实客户、媒体或线上验收结论。

## 3-1 学员单轮回放

本机四源服务通过 `POST /api/ai/v1/replay-runs` 同步生成一轮草稿。启动端口默认 12089，请求头使用 `Content-Type: application/json`、`X-SCRM-LIVE: 1` 和 UUID 格式的 `Idempotency-Key`。同一进程、相同键与输入可复用结果，主动重测使用新键并保留 questionId。字段见 [OpenAPI](./openapi.json) 的 ReplayTurnInput、ReplayTurnCompleted 和 ReplayTurnFailed。

```json
{
  "agentId": "teacher-twin",
  "businessLine": "3-1",
  "currentTime": "2026-11-20T10:00:04+08:00",
  "context": { "conversation": { "id": "g-1" }, "student": { "id": "s-1" }, "teacher": { "id": "t-1" } },
  "history": [
    { "messageId": "m-1", "role": "teacher", "senderId": "t-1", "type": "text", "text": "你卡在哪一步？", "sentAt": "2026-11-20T09:59:00+08:00" }
  ],
  "question": { "questionId": "q-1", "messages": [
    { "messageId": "m-2", "type": "text", "text": "我用安卓手机，只有晚上能练。", "sentAt": "2026-11-20T10:00:01+08:00" },
    { "messageId": "m-3", "type": "text", "text": "今天先练哪一步？", "sentAt": "2026-11-20T10:00:04+08:00" }
  ] }
}
```

history 可省略，question.messages 至少一条。每条可以是文字、原图、视频、带转写的语音、链接摘要或文件名。图片及视频用公司 COS 原件 url，语音用 transcript，文件名仅说明附件存在。历史消息带 student、teacher 或 other 角色，本轮消息归属于 context.student。有引用关系时可提供 replyToMessageId。消息按原序传入；调用方决定怎样合并连续发言。currentTime 取最后一条本轮消息的时间。运行只使用当前时点及以前的消息，真实老师后续回答供回放后对照。每个请求最多 8 MiB，本轮消息文本合计最多 4,000 字符；历史按整轮传入。

```json
{
  "runId": "0cf54b3d-12b3-4c9f-93a5-2828273a9620",
  "questionId": "q-1",
  "status": "completed",
  "reply": {
    "outcome": "clarification",
    "reason": "现有信息不足以判断学员正在练哪项操作，需要确认当前步骤。",
    "messages": [{ "type": "text", "text": "你现在练到哪一步了？" }]
  },
  "selfCheck": "问清了当前步骤，学员补充后才能给出具体操作。",
  "longTermMemory": "学员使用安卓手机，通常只有晚上能练习。",
  "reviewDisposition": {
    "mode": "coach_review",
    "status": "pending",
    "automaticSendAllowed": false,
    "candidateAvailable": true,
    "reasons": [],
    "evidenceStatus": "not_required",
    "redacted": false
  },
  "automaticSendAllowed": false,
  "traceId": "e6fbee3aeea246558ac2fd420f983348"
}
```

reply、clarification、partial、human_required、no_reply 分别表示完整作答、追问、部分作答、需要人工和无需接话。clarification 恰好有一条消息，reply 和 partial 有 1–4 条；human_required 和 no_reply 均允许 0–4 条候选消息，不要求清空已有草稿。partial 在 reason 中说明已答和待处理事项。模型生成初稿、reason、selfCheck 和 longTermMemory。Runtime 对未核实的资料链接及缺少图片依据的答复进行修正，并同步更新处理决定、理由和自检。longTermMemory 仅为长期记忆建议，本次回放不持久化。

运行完成时返回 HTTP 200。Runtime 检查回复正文、处理理由和自检。通过时返回 `status: "completed"`，命中违禁词时返回 `status: "prohibited_word"`。两种状态都从 `reply.messages` 取草稿，都必须携带 `reviewDisposition` 和顶层 `automaticSendAllowed: false`。completed 仅表示生成完成，绝不是发送许可。页面遇到 prohibited_word 时展示「含违禁词，待老师审核」及候选草稿；无候选时展示业务决定和空草稿说明。

`reviewDisposition` 固定为 `mode: "coach_review"`、`status: "pending"`、`automaticSendAllowed: false`；`candidateAvailable` 表示是否存在候选，`reasons` 为审核原因代码数组，`evidenceStatus` 为 supported / insufficient / not_required，`redacted` 标记是否脱敏。可选 `policyViolations` 数组中的每项仅含 version、ruleIds 和 stage，不包含错误对象专用的 field。

接入方使用 [发送适配器](../../../runtime/src/learner-reply-delivery.ts) 传入 HTTP 状态、完整 JSON 和已有发送函数。任何有候选的结果（包括 human_required、no_reply 及 completed）均返回 teacher_review；只有无候选且 outcome 为 no_reply 时返回 no_reply，其余无候选结果仍交老师审核。当前 dispatch 永不调用 sender，不能以 completed 或已有业务授权绕过审核。老师审核页展示候选草稿及审核信息。

命中“养号”时的出参节选如下。

```json
{
  "status": "prohibited_word",
  "automaticSendAllowed": false,
  "reviewDisposition": {
    "mode": "coach_review",
    "status": "pending",
    "automaticSendAllowed": false,
    "candidateAvailable": true,
    "reasons": ["POLICY_BLOCKED"],
    "evidenceStatus": "not_required",
    "redacted": false
  },
  "reply": {
    "outcome": "clarification",
    "reason": "先确认学员收到的是哪条指引。",
    "messages": [{ "type": "text", "text": "你看到的是哪一条关于养号的提示？" }]
  }
}
```

调用方在非 2xx 时也应读取 JSON。已受理的运行以 `status: "failed"` 返回 runId、传入的 questionId、traceId 和 error。请求在进入运行之前被拒绝时（如参数无效、并发已满），返回 `status: "rejected"`、traceId 和 error。此时没有新 runId。幂等重放复验失败也会拒绝此次读取。

error.code 供程序分支，message 供操作人员查看，stage 标明失败环节，已知具体原因时返回 reason。retryable 表示是否适合在相同配置下再试。暂时性故障可由调用方按自己的重试策略处理。已受理的失败用原幂等键可取回同一结果，发起新尝试须使用新键。技术失败时没有候选回复。

| HTTP | error.code | stage / reason | 调用方处理 |
|---|---|---|---|
| 502 | MODEL_FAILED | route / truncated | 单次工具决策的输出上限为 3,000 tokens。达到上限并被截断时，记录 traceId 以便核查。 |
