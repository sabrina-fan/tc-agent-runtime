# tc-cloud × Runtime 接口协作清单

状态：协作提案，待双方及业务确认；不是已实现接口清单，也不是上线承诺。核验日期：2026-11-10。

## 1. 边界与分工

- **我们负责 Runtime / lingxi / Langfuse**：AI API、运行与候选编排、知识检索与评审、前端交互、脱敏观测及适配测试；不替 Java 修改业务事实或签发业务权限。
- **tc-cloud 同事负责 Java**：可信身份、引用归属、班期课程与权益事实、正式来源及素材权限；后期实现事件可靠交接、权威版本/接管校验、底层发送与回执查询。
- **业务负责人确认答案规则和班期映射**：教研/运营确认可回答范围、正式内容版本、课程/班期/阶段对应及缺失时的话术；产品/业务确认人工介入和自动发送策略。不得把这些业务决策默认交给用户研发或让模型猜测。研发只评估可行性、实现和验证。
- **当前本地 v1 仅固定开发身份、文本联调，不用于生产**。不能因此宣称真实登录、跨租户隔离、媒体、自动接管、发送或送达闭环已完成。现有 v1 文档是目标协议，本地局部实现不代表全部落地。
- 第一阶段只读，不启用事件触发、不改接管开关、不发送、不改权益。后期能力独立评审和验收；老师助手保持只读，学员可见内容仅取数字分身已审核候选。
- 本文只读取 tc-cloud Git 对象 `88e2a1806c6c16e5146d7199c50194b21ea4c8b8` 及 Runtime 的 `scrm/docs/agent-api/v1`、`scrm/docs/message-intake`。未读取其他版本或运行时代码、未验证部署环境；固定身份/文本限制是本次已明确的交付边界。
- 不复制真实学员资料、聊天正文、内部地址、配置值或密钥。样例与验收统一使用隔离环境合成数据；认证凭证另走安全配置渠道，禁止进入模型、日志、Langfuse 或本文。

## 2. 分期与交付门槛

| 阶段 | 协作项 | 同事可交付的最小结果 | 进入下一阶段的条件 |
| --- | --- | --- | --- |
| P1 只读联调 | C01～C05：身份、引用、班期课程版本、权益、来源/素材权限 | Java 字段映射与错误表、只读适配入口、合成样例、隔离/缺失/冲突用例结果 | 业务签认答案规则与班期映射；双方通过只读验收。P1 不承诺生产开放 |
| P2 事件驱动 | C06～C08：可靠事件、唯一合并触发、人工介入与 freshness | 持久化交接、重投恢复、单一主链切换方案、版本守卫；先只生成推荐 | 旧链路与新链路不会双生成/双发送；乱序、崩溃、人工介入验收通过 |
| P3 发送闭环 | C09～C10：发送幂等、受理/送达分离、UNKNOWN 对账 | 逐消息账本、真实通道能力说明、回执/对账与人工处置流程 | 发送权限、资源外发与 freshness 再验；UNKNOWN 不自动重发；业务单独批准开放 |

交付状态分别标记：`待确认 → 契约确认 → Java实现 → 联调通过 → 环境验收`。源码存在、静态样例通过与生产可用是不同状态；不约定未经测量的吞吐、延迟或 exactly-once。

## 3. 现有依据与不能直接复用的部分

下列 tc-cloud 路径均相对上述固定对象，不代表当前工作树或已部署版本。为简洁，`W` 指 `tongchong-module-wecom/tongchong-module-wecom-server/src/main/java/cn/iocoder/tongchong/module/wecom/service/wecom/ai`，`A` 指 `tongchong-module-ai/tongchong-module-ai-server/src/main/java/cn/iocoder/tongchong/module/ai`。

| 已核验依据 | 对本清单的影响 |
| --- | --- |
| `A/service/customerservice/sidebar/AiWecomSidebarAuthService.java`：一次性授权码、侧边栏会话、后台用户/企微成员绑定校验 | 有可复用认证能力，但不是下面 C01 拟议入口；会话验证本身不能证明任意学员/资源可访问 |
| `docs/api/ai-student-query.md`；`tongchong-module-user/tongchong-module-user-api/src/main/java/cn/iocoder/tongchong/module/user/api/ai/AiStudentQueryApi.java` | 已有只读画像、阶段、老师及 current-context 声明。CRM 学员 ID 不等于员工/企微 ID；专用查询凭证不能替代老师对象授权；CommonResult 非零 code 不能当空数据 |
| `docs/api/ai-camp-audience.md`；`tongchong-module-user/tongchong-module-user-server/src/main/java/cn/iocoder/tongchong/module/user/dal/dataobject/scrm/ScrmCurriculumDO.java` | 已有员工可联系班期名单与课程实体依据；名单不是完整课表/课程版本接口，也不是未来持续发送授权。该课程 DO 不提供本清单所需的发布版本合同 |
| `W/event/WecomAiPersistedMessageHandler.java`；`W/merge/WecomAiMessageMergeService.java:79` | 旧链路是存档落库后本地合并，租约、activeKey 唯一性和 CAS 保证活动桶；不能另加一条原始消息回调就保留旧派发不变 |
| `W/event/WecomAiEventOutboxService.java:39`、`:50`；`W/event/WecomAiResultInboxService.java:41`、`:67` | 已有完整旧任务/自动发送事件的 Outbox 和 Java 回投 Inbox；不等于 Runtime 已有消息 Inbox，也不等于已经实现原始消息跨服务 Outbox |
| `W/runtime/WecomAiFreshnessGuard.java:92`、`:172`；`W/runtime/WecomAiSessionControlService.java:48`、`:71` | 不仅四类业务版本，还检查会话、最新消息、开关及截止时间。旧会话开关权威在 Java MongoDB；存在管理员分支，不能简化为任何人可改或绝对只有归属老师可改 |
| `W/send/WecomAiSendStateService.java:88`、`:160`、`:199`、`:250` | 旧发送已有唯一记录/CAS、ACCEPTED 和 UNKNOWN、租约过期禁止自动重发；不证明下列新发送接口或 delivered 回执能力已存在 |
| Runtime `README.md:16`、`03-runtime-and-tools.md:31`、`:45`、`:58`；`openapi.json` 的 Evidence/ResourceDescriptor/DeliveryRequest/DeliverySnapshot | AI 对外字段以现有 OpenAPI 为准；Java 工具经适配进入该协议，不把本提案字段直接塞入禁止附加字段的对象 |
| `../../message-intake/v0.2/README.md:82`、`:136`；v0.1 已被取代 | intake v0.2 是历史迁移草案，不是本次实现证明。其中回调/尾随选项、开关迁入 Runtime、前端零改动等不能当已定承诺；与固定对象及本次分期冲突处需重新签认 |

## 4. 所有条目共用的逻辑约定

**以下 `/internal/...` 均为拟议、未实现的新协作路径，只用于讨论能力拆分；不得当作 Java 现有 HTTP 接口。** Java 同事可用已有 RPC 适配或另定路径，签认后再冻结。Runtime 的 `/api/ai/v1/...` 仍以本目录 OpenAPI 为准，本文不修改它。

| 类型/字段 | 类型与必需性 | 约束 |
| --- | --- | --- |
| `Id` / `Version` | 非空 `string` | 不透明且限定所属域；Java Long ID 由适配层无损转十进制字符串，不经 JS 浮点数；版本不跨域比较 |
| `Time` | RFC3339 含时区 `string` | 逻辑层统一时间；Java 毫秒或本地时间按明确协议适配，不猜单位/时区；日精度事实保留日期精度 |
| `AuthContext` | 对象，业务请求必需，来自可信通道，不接受前端自报 | `tenantId:Id`、`actorId:Id`、`principalType:USER或SERVICE`、`scopes:string[]` 必需；SERVICE 仍需绑定操作范围，代表老师操作时绑定老师身份 |
| `ContextRef` | 对象，成员按场景必需 | `studentId:Id`、`courseId:Id`、`enrollmentId:Id` 按对象提供；`conversationRef:{channel:wecom,conversationId:Id}` 在消息/事件/发送场景必需。引用不是授权声明 |
| `Meta` | 所有成功结果必需 | `requestId:Id`、`readAt:Time`、`version:Version或null`、`asOf:Time或null` 必需；readAt 只是读取时刻，不能冒充来源生效/更新时间；单页读取不代表全局一致快照 |
| `Error` | 所有错误必需 | `code:string`、`message:string`（脱敏）、`retryable:boolean`、`requestId:Id` 必需；`fieldErrors:{path:string,message:string}[]` 可选。错误映射至 v1 时由 Runtime 适配，不额外改变 v1 Error |
| 缺失结果 | 字段显式 `null` 或按条目返回状态 | 区分缺事实、已确认没有、歧义和依赖失败；不能用空数组/0/成功掩盖权限或依赖异常 |

共同错误语义：400 参数错误；401 身份无效；403 操作无权限；404 不存在或不可见对象（统一外显，避免枚举）；409 版本/归属/幂等冲突；422 能力不支持；429 限流；503 依赖失败。下述业务码均为**拟议码**，不是断言 Java 已存在这些枚举。Java 如返回 HTTP 200 + CommonResult，Runtime 必须校验业务 code 后再映射。

每项默认带 AuthContext、Meta/Error，测试使用两个合成租户、两个老师和可撤销的合成对象。负责人指角色，具体接单人由双方指定。

## 5. P1：只读能力清单

### C01 可信身份解析

拟议未实现：`POST /internal/ai-cooperation/v1/identity/resolve`（只读身份验证，不修改业务）。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | 可信登录或侧边栏凭证：安全请求头 `string`，必需；服务调用凭证与用户凭证用途分开。`requestId:Id` 必需；body 不允许 tenantId/actorId 覆盖身份 |
| 出 | `identity:AuthContext`、`authVersion:Version`、`expiresAt:Time` 必需；`corpId:Id`、`memberId:Id` 在企微会话场景必需 |

- **错误**：401 `IDENTITY_INVALID`（缺失/过期/绑定不符）；403 `SCOPE_DENIED`；503 `AUTH_UNAVAILABLE`。不得失败后自动退回固定开发身份或其他登录方式。
- **验收**：有效凭证得到绑定身份；过期/被撤销拒绝；篡改租户/老师参数不能提权；后台用户与企微成员不匹配拒绝；认证依赖宕机返回明确失败。
- **负责人/依赖**：Java 认证/system/ai 负责人主责，我们做 Runtime 校验适配、lingxi 凭证传递；依赖现有登录链和可信服务通道方案。P1 完成不等于生产认证验收。

### C02 引用授权与消息只读

拟议未实现：`POST /internal/ai-cooperation/v1/context/resolve`。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | `context:ContextRef` 必需（一般课程问答可无 studentId）；`purpose:generate或teacher_query` 必需；`messageIds:Id[]` 使用真实消息引用时必需且非空，否则可省 |
| 出 | `resolvedContext:ContextRef`、`authorizationVersion:Version`、`allowedActions:string[]` 必需；`ownerActorId:Id或null` 必需；有会话时 `conversationVersion:Version` 必需 |
| 出 | `messages:{messageId:Id,seq:Id,senderRole:customer或employee,messageType:string,text:string或null,occurredAt:Time,mediaState:none或pending或ready或unsupported}[]`，请求消息时必需；正文只返回已授权最小范围 |

- **错误**：403 `ACTION_DENIED`；404 `REFERENCE_NOT_VISIBLE`；409 `CONTEXT_MISMATCH`（学员/课程/入营/会话/消息归属不一致）、`IDENTITY_AMBIGUOUS`；422 `MESSAGE_TYPE_UNSUPPORTED`。不得按手机号/昵称猜学员。
- **验收**：合法引用读取成功；跨租户/非本老师/别的会话消息均拒绝且不泄露正文；同一外部标识多学员不自动挑选；助手普通课程问答不强制选学员；切换学员不能复用冲突 thread。媒体未就绪不假称已理解。
- **负责人/依赖**：Java user/wecom/system 负责人主责关系解析和逐对象授权，我们负责线程绑定与最小化输入；依赖 C01、可靠 ID 映射。已有租户级查询凭证不能替代本项老师级授权。

### C03 班期、课程版本与真实课表

拟议未实现：`POST /internal/ai-cooperation/v1/courses/context`。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | `context:ContextRef` 必需；`onDate:string(YYYY-MM-DD)`、`timezone:string(IANA)` 查询课表时必需；未给班期且存在多个合法关系时不默认取“最新” |
| 出 | `resolution:resolved或missing或ambiguous`、`reasonCode:string或null` 必需；`choices:{courseId:Id,enrollmentId:Id,campRef:{kind:experience或delivery,campId:Id}}[]` 必需（仅返回已授权选项） |
| 出 | resolved 时 `courseId:Id`、`enrollmentId:Id`、`campRef`、`mappingVersion:Version`、`curriculumVersion:Version`、`scheduleVersion:Version` 必需；`businessStage:string或null` 必需但不等同课程/班期 |
| 出 | resolved 时 `scheduleState:known或missing`、`schedule:{lessonId:Id,lessonVersion:Version,title:string,startsAt:Time或null,timezone:string,status:scheduled或cancelled或unknown}[]` 必需；known + 空数组表示已确认当天无课，missing 表示缺排课事实，不能拿模板冒充 |

- **错误/缺失**：404 引用不可见；409 `COURSE_CONTEXT_CONFLICT`；503 `SCHEDULE_UNAVAILABLE`。正常业务缺事实用 missing/ambiguous，未获得可信版本不得伪造 resolved；必要时降级为缺信息/人工澄清。
- **验收**：同一学员两班期返回可选项而非猜测；体验/交付同号班期不串；改期、转班、课程发布换版可观察到相应版本改变；无课表与明确当天无课可区分；业务阶段不能直接充当 courseId/知识库名。
- **负责人/依赖**：Java user/课程负责人提供事实与版本，我们做课程工具与知识版本适配；**业务/教研主责签认班期映射和生效口径**，研发不拍板。依赖 C02 及业务签认表；课程现有 DO 没有完整版本合同时由 Java 明确补足方案，不承诺已有。

### C04 学员权益只读

拟议未实现：`POST /internal/ai-cooperation/v1/entitlements/check`。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | 含 studentId/courseId/enrollmentId 的 `context:ContextRef`、`action:read_course或preview_asset或deliver_asset` 必需；`resourceRef:{resourceId:Id,version:Version}` 资源动作时必需。P1 只查询判定，不执行 preview 签发或 deliver |
| 出 | `decision:allowed或denied或unknown`、`reasonCode:string或null`、`entitlementVersion:Version或null`、`validFrom:Time或null`、`validUntil:Time或null` 必需；allowed 必须有可信 entitlementVersion；`sourceRefs:Id[]` 必需 |

- **错误/缺失**：404 对象不可见；503 `ENTITLEMENT_UNAVAILABLE`；正常无权益返回 denied + 原因，事实不足返回 unknown，不能当 allowed。订单已支付、业务阶段和可联系名单不直接等于当前权益。
- **验收**：有效、过期、退营/转出、取消授权分别返回正确判定；退款是否影响权益按业务签认规则测试，不由研发推定；查询失败不返回“没有权益”；教师可看不等于学员可收；撤销后版本变化可见。
- **负责人/依赖**：Java user/权益负责人主责，我们消费判定并失败关闭；业务确认退款/转班/历史权益口径。依赖 C02/C03、权益权威数据，P3 发送前必须重查，P1 结果不作持续授权。

### C05 正式来源、素材元信息与权限

拟议未实现：`POST /internal/ai-cooperation/v1/content/query`（只读检索元信息，不返回永久下载地址）。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | `context:ContextRef` 必需（一般课程问题可为空对象）；`query:string`、`sourceRefs:Id[]`、`resourceRefs:{resourceId:Id,version:Version}[]` 中至少一种必需且非空；`audience:teacher或student`、`purpose:answer或preview或delivery` 必需 |
| 出 | `sources:{sourceId:Id,kind:business_fact或knowledge或conversation或media_observation,title:string,referenceId:Id,version:Version或null,asOf:Time或null,publicationState:published或withdrawn或unknown,excerpt:string可选}[]` 必需；excerpt 仅最小授权片段 |
| 出 | `resources:{resourceRef:{resourceId:Id,version:Version},type:image或video或file或link或audio,title:string,previewSupported:boolean,deliveryModes:(native或controlled_link)[],permissionVersion:Version,access:allowed或denied或unknown,reasonCode:string或null}[]` 必需 |

- **规则**：正式答案证据须为业务认可的已发布内容；未知版本/时点显式 null，不用读取时间补造。preview 与 delivery 分开判定；denied/unknown 的内部工具结果可为空 deliveryModes，但不得原样输出为 v1 ResourceDescriptor，只有已确认可用资源才进入该集合。临时地址、签名令牌、内部路径均不进入模型、候选或 Langfuse。
- **错误**：404 `CONTENT_NOT_VISIBLE`；409 `RESOURCE_VERSION_CHANGED`；422 `DELIVERY_MODE_UNSUPPORTED`；503 `CONTENT_UNAVAILABLE`。旧版/撤回/仅后台可读素材不能因“能搜到”就外发。
- **验收**：同问题不同课程版本不串证据；撤回来源不可继续作正式答案；后台可预览但学员无权时不可交付；只准 controlled_link 不自动改裸文件；素材换版不复用旧授权；没有素材理解证据不声称看过视频。
- **负责人/依赖**：Java 内容/素材负责人供正式来源、版本和权限；我们负责索引检索、v1 sources/resources 适配及证据评审；教研/内容业务负责人签认正式答案来源。依赖 C02～C04。P1 只读权限/元数据，短效签发和真实媒体通道留 P3。

## 6. P2：可靠事件与人工介入

### C06 Outbox / Inbox 可靠交接

拟议未实现：Java Outbox 推送 Runtime `POST /internal/message-intake/v1/events`；结果确需回写 Java 时，Java 接收 `POST /internal/ai-cooperation/v1/results`。HTTP 是候选传输，MQ 亦可；只选一个主入口，补偿走同一去重域。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 事件入 | `schemaVersion:string`、`eventId:Id`、`eventKey:Id`、`eventType:customer_text或conversation_invalidated或context_changed`、`tenantId:Id`、`corpId:Id`、`conversationRef`、`occurredAt:Time`、`payloadHash:string(SHA-256)` 必需；tenantId 必须与可信发布权限一致，不回退默认租户 |
| 定位入 | `messageRef:{messageId:Id,seq:Id}` 消息事件必需；`conversationVersion:Version`、`sourceVersion:Version` 必需；正文优先按授权引用回查，不带完整旧 AI Prompt/任务策略 |
| 确认出 | `eventId:Id`、`receipt:persisted或duplicate或conflict` 必需；persisted/duplicate 表示持久化接入，不表示已生成/已发送；同 key 异 hash 返回 409 |
| 结果入/出 | 如启用回写：`resultEventId:Id,eventId:Id,runId:Id,inputRevision:Id,resultVersion:Version,outcome:string` 必需；接收方持久化后返回同类 receipt，不能用旧结果覆盖新版本 |

- **错误**：400 `EVENT_SCHEMA_INVALID`；403 `PUBLISHER_SCOPE_DENIED`；409 `EVENT_PAYLOAD_CONFLICT`；503 `INBOX_UNAVAILABLE`（未持久化不能成功 ACK）。发布失败须可重投；永久非法事件隔离告警，不无限空转。
- **验收**：写业务事实后、发事件前崩溃可补偿；发出但 ACK 丢失会重复投递而不重复生成；Inbox 持久化后处理崩溃可租约恢复；旧版本/乱序回投不覆盖新结果；同 key 异载荷可定位告警。需证明跨存储崩溃窗口的补偿，不能只写“使用 Outbox 所以原子”。
- **负责人/依赖**：Java wecom 主责业务 Outbox、补偿和可选结果 Inbox；我们主责 Runtime Inbox、租约恢复、结果 Outbox（若启用）。依赖 C01/C02、事件保留/重试/隔离策略及 C07 主链选择。旧 Java Outbox/Inbox 可参考但不可宣称已接新 Runtime。

### C07 连续消息合并与唯一生成触发

拟议未实现：经 C06 事件入口驱动，不另开绕过去重的 replay/手动自动触发通道。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 输入/配置 | `mergeScope:{tenantId:Id,corpId:Id,conversationId:Id,studentId:Id,ownerActorId:Id}`、`eventKey:Id`、`seq:Id`、`mergeWindowMs:integer>0`、`hardDeadline:Time` 必需；身份映射不明不得入桶；窗口值待业务和容量验证 |
| 桶/封口结果 | `mergeId:Id,mergeVersion:Version,messageIds:Id[],triggerMsgId:Id,inputRevision:Id,state:waiting或sealed或invalidated` 必需；sealed 才绑定 `runId:Id`，稳定去重键由服务端生成；只保留一个有效主链 |

- **主链选择**：建议 Runtime 接原始合规事件并持有合并/生成账本；切换时 Java 对该范围停止旧合并后的 AI 派发及旧 AUTO_SEND。若保留 Java 合并，则只发布封口后的稳定输入快照，Runtime 不再二次按原消息生成。**二选一，未确认前不开启 P2。**
- **错误**：409 `TRIGGER_ALREADY_BOUND` / `MERGE_VERSION_CONFLICT`；422 `TRIGGER_INELIGIBLE`；503 `MERGE_STORE_UNAVAILABLE`。合规客户文本/已转写语音与内部成员失效事件按固定对象规则适配；其他媒体不会因 v1 支持媒体就自动获得触发资格。
- **验收**：连续三条客户消息只封口一个有效生成；重复事件/replay/实例竞争不多建 Run；封口前成员发言使旧桶失效；封口后新消息使旧 inputRevision 失效；晚到低序号不覆盖已更新输入；群聊无可靠学员定位时不自动挑首人回复。
- **负责人/依赖**：我们主责选定方案下 Runtime 生成账本和 lingxi 去重展示；Java wecom 主责停旧链/切流范围和事件定位。依赖 C06/C08、业务签认资格和合并窗口；多实例方案另验，不承诺跨通道 exactly-once。

### C08 人工介入、接管状态与 freshness

拟议未实现：`POST /internal/ai-cooperation/v1/freshness/check`（只读）；后期开关变更 `PUT /internal/ai-cooperation/v1/conversations/control`（P1 禁用）。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 校验入 | `context:ContextRef`、`expectedInputRevision:Id`、`expectedVersions:object`、`purpose:display或delivery` 必需；expectedVersions 必含 `conversation,stage,owner,permission,strategy,sessionControl,course,entitlement:Version或null` 及 `resource:{resourceId:Id,version:Version,permissionVersion:Version}[]`；无资源时为空数组，未涉及域可 null，不得空缺冒充已验证 |
| 校验出 | `decision:fresh或stale或unproven`、`currentVersions:object`、`latestRelevantSeq:Id或null`、`archiveHighWater:Id或null`、`checkedAt:Time`、`validUntil:Time或null`、`reasonCodes:string[]` 必需；fresh 不表示未来永久有效 |
| 开关入/出 | 入 `context,override:inherit或on或off,expectedVersion:Version` 必需；出 `override,sessionControlVersion:Version` 必需。操作人取可信身份；不接受自报 administrator |

- **权威与竞态**：默认保留 Java 的业务归属/权限/会话开关权威，我们只存派生快照；迁移权威须另行批准，禁止双写。普通老师按归属授权，管理员必须真实权限校验；开启仍受业务总开关上限约束。显示前重核；发送时 Java 将版本校验与发送领取关联，不能凭一次提前读取消除竞态。
- **错误**：403 `CONTROL_DENIED`；409 `FRESHNESS_CONFLICT` / `CONTROL_VERSION_CONFLICT`；503 `FRESHNESS_UNPROVEN`。存档水位读取成功不等于消息已实时追平；迟延阈值、hardDeadline 无法证明时失败关闭。
- **验收**：老师/同事发言、换老师、权限降级、策略/班期/资源换版、开关关闭分别使旧候选 stale、运行 superseded 或未发部分停止；校验与领取之间发生介入应被版本 CAS 拒绝；两个开关并发更新仅一个成功；依赖超时不能仍可自动发送；在途发送只对账，不承诺撤回。
- **负责人/依赖**：Java wecom/system/user 负责权威版本、开关及发送领取守卫；我们负责 Runtime 作废/停止与 lingxi 陈旧提示。依赖 C02～C07、业务签认管理员范围和 freshness 时效阈值。旧四类版本不足以覆盖全部输入变化。

## 7. P3：逐消息发送与对账

### C09 冻结方案、发送幂等与资源再授权

拟议未实现：`POST /internal/ai-cooperation/v1/messages/send`。面向调用方的 Runtime deliveries 请求仍只用现有 OpenAPI 的四个字段，不接收任意 targetId/正文/URL；下列内部字段由 Runtime 从冻结记录构造，Java 再授权。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 内部入 | `deliveryId:Id,runId:Id,candidateId:Id,planRevision:integer>=1,planHash:string(SHA-256),expectedInputRevision:Id,messageId:Id,position:integer>=0,sendKey:Id,payloadHash:string(SHA-256),context:ContextRef` 必需 |
| 内容入 | `messageType:text或image或video或file或link` 必需；text 时 `text:string` 必需；资源消息 `resourceRef:{resourceId:Id,version:Version},deliveryMode:native或controlled_link` 必需；任意远程 URL 不作为授权素材 |
| 出 | `businessSendId:Id,sendAttemptId:Id,status:accepted或failed或unknown,reasonCode:string或null,acceptedAt:Time或null,receiptVersion:Version` 必需；accepted 不填写虚构送达时间 |

- **幂等与安全**：唯一作用域至少含租户/操作主体/通道/sendKey；同 key 同载荷返原记录，异载荷 409。另对冻结执行的 `(deliveryId,messageId)` 设唯一约束，防换 key 重复投递。Runtime 创建 Delivery 按 tenant/actor/操作幂等；是否允许同方案另建 Delivery 再发需业务单独确认，不能借此绕过 UNKNOWN。资源的实际外发需 Java 当次再验权益、版本和模式，受控短效签发留在适配器，不进入候选/hash/Prompt。
- **错误**：409 `SEND_KEY_CONFLICT` / `PLAN_CHANGED` / `INPUT_STALE`；403 `DELIVERY_DENIED`；422 `CHANNEL_CAPABILITY_UNSUPPORTED`；503 仅在可证明未领取/未提交时表达可安全重试的依赖失败。领取后超时、连接断开或落账不确定转 unknown，不能标为普通可重试失败。
- **验收**：重复点击、网络重试、两实例竞争只产生一份业务发送记录；同 key 改正文被拒；预检失败整套不启动；按 messages 顺序发送，中间失败/unknown/人工介入停止剩余部分；文字已受理而素材失败不回滚文字，也不静默删素材续发；助手无发送权限。
- **负责人/依赖**：我们负责 Runtime 冻结方案、顺序与逐条账本、lingxi 状态展示；Java 负责目标解析、通道适配、领取去重和资源再验。依赖 C01～C08、真实通道类型/幂等保留期/回执能力确认；默认先文本，不承诺所有媒体可发。

### C10 受理不等于送达，UNKNOWN 只对账

拟议未实现：`GET /internal/ai-cooperation/v1/messages/{businessSendId}/status`；发送响应丢失时按 `sendKey` 查询同一记录的拟议只读入口 `POST /internal/ai-cooperation/v1/messages/status-query`。不触发新发送。

| 方向 | 字段、类型、必需性 |
| --- | --- |
| 入 | `businessSendId:Id` 或 `sendKey:Id` 二选一必需；由可信身份约束租户/接收对象；`knownReceiptVersion:Version` 可选 |
| 出 | `businessSendId:Id,sendKey:Id,sendAttemptId:Id,status:sending或accepted或delivered或failed或unknown,receiptVersion:Version,reasonCode:string或null,checkedAt:Time` 必需 |
| 出 | `acceptedAt:Time或null,deliveredAt:Time或null,evidenceRef:Id或null,nextCheckAt:Time或null,reconciliationState:pending或resolved或manual_required` 必需；delivered 必须有可验证送达证据及时间。回执另携 `eventId:Id`（若走推送）、`businessSendId,sendAttemptId,receiptVersion` 防重复/迟到覆盖 |

- **规则**：accepted 只表示通道受理；没有送达能力时保持 accepted，不用等待时长推断 delivered。UNKNOWN 先查原 key/原业务记录、通道回执及审计；查无记录不证明未发。租约过期、客户端取消、重启均不允许自动换 key/attempt 重发；到约定对账期限仍无证据则人工处理，期限由业务和通道负责人确认。
- **错误**：404 `SEND_RECORD_NOT_VISIBLE`（不转换为安全重发许可）；409 `RECEIPT_VERSION_CONFLICT` / `ATTEMPT_MISMATCH`；503 `STATUS_UNAVAILABLE`（保留原已知状态/unknown）。互相矛盾的回执隔离核查，不凭收到顺序任意覆盖。
- **验收**：发送超时但后来证实受理，只更新原记录；UNKNOWN 长期未解转人工不重发；重复回执幂等，旧 attempt 不覆盖新处置；受理后可信异步失败可纠正且留历史；没有送达证据不能显示送达；只有逐条全部 delivered 才聚合 delivered，有未决 unknown 就明确 unknown，部分成功/失败显示逐条明细与 partially_sent。
- **负责人/依赖**：Java 发送/通道负责人供权威查询和回执、处置审计；我们做 Runtime 对账调度、状态聚合和 lingxi 提示，Langfuse 只记录脱敏关联与状态不作发送权威账本。依赖 C09、通道可查询标识/回执能力及业务指定人工对账负责人。

## 8. 待签认决策表

| 决策 | 决策负责人 | 研发需准备/默认安全行为 | 阻塞点 |
| --- | --- | --- | --- |
| 哪些正式内容可回答、答案禁区、证据缺失如何澄清 | 业务/教研/产品 | 提供合成问题、来源版本与缺信息示例；不把评分当答案规则 | P1 答案业务验收 |
| CRM 学员、入营关系、体验/交付班期、课程/知识版本/阶段映射及生效时间 | 业务运营/教研主责，Java 数据负责人核实事实 | 输出 ID 域与冲突示例；有歧义先澄清，不按名称/最新订单猜班期 | C03，非用户研发决策 |
| 退款/转班/结营后权益与素材外发方式 | 权益业务/内容负责人 | 分别测试 read/preview/delivery；未知关闭外发 | C04/C05，P3 |
| 新协作入口、凭证传播、对象授权及版本来源 | Java 负责人和我们共同确认 | Java 给字段映射/错误封装，我们给 v1 适配与测试；路径未定不宣称已实现 | P1 Java 联调 |
| 原始事件由 Runtime 合并，或 Java 封口后交接；停旧链切流范围/回退 | 双方技术负责人，业务批准切流范围 | 只能一个有效生成/发送主链；回退前停新发送并核对在途记录 | P2，不是简单双发或 Nginx 改向 |
| 开关权威、管理员例外、人工介入与 freshness 阈值 | Java 权限负责人 + 产品/业务 | 默认 Java 权威、Runtime 派生；无新鲜度证据不自动执行 | C08/P3 |
| 发送开放范围、重复人工再发、UNKNOWN 对账期限和接单人 | 产品/业务 + Java 通道负责人 | 先文本/显式授权；UNKNOWN 不重发；如无 delivered 证据只展示受理 | P3 |

## 9. 给 tc-cloud 同事的执行顺序与回传模板

1. 指定 C01～C05 各项 Java 接单人，回传现有可复用能力及缺口；先提交字段映射/错误表，不要求沿用本文拟议路径，也不迁移旧 Java AI Prompt、阈值或任务协议。
2. 请业务负责人签认答案规则、班期映射与权益口径；Java 返回 ID 域、可用版本来源及缺失/歧义样例，我们据此做 Runtime/lingxi 只读适配。
3. 在隔离联调环境交付合成成功/拒绝/缺失/冲突/依赖失败样例与测试结果；认证凭证安全交付，不粘进文档或 Trace。只读验收通过后再评审 C06～C08，最后独立评审 C09～C10。
4. 每项回传：`条目ID｜Java接单人｜业务确认人（适用时）｜实际路径/字段映射｜契约状态｜依赖/阻塞｜合成验收证据｜未验证事项`。无人签认或能力未具备时显式标记阻塞，不用“已支持”占位。

## 10. 本次文档核验范围

- 目标文件：`D:/project/tc-agent-runtime/scrm/docs/agent-api/v1/tc-cloud-cooperation.md`。
- C01～C10 均列出拟议能力、字段类型/必需性、错误、验收、负责人和依赖；P1 只读，事件与发送后置。
- 本次仅编写此 Markdown；未修改 OpenAPI、代码、配置或其他文件，未运行可能生成报告的验证脚本；未调用真实业务接口、未做环境联调/生产验收，未 commit、未 push。
