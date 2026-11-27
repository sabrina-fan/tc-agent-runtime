# 状态、租户隔离与可靠执行

## 1. 标识与版本

所有跨 Java/Node 的业务 ID 使用不透明字符串，避免 Java Long 经 JavaScript 丢失精度。时间使用 RFC3339 UTC；持续时间使用整数毫秒，UI 按用户时区显示。

| 字段 | 生成/权威方 | 语义 |
| --- | --- | --- |
| `tenantId/corpId` | Java | 业务租户与企微企业，不假设二者一一对应 |
| `studentId/teacherId/conversationId` | Java | 经权限检查的本次对象；群聊需显式解析学员，不能按群 ID 推断 |
| `taskId` | Java | 一批输入的一项回复任务 |
| `generation` | Java，递增整数 | 同任务的重新生成/新输入代次；只有用户/业务触发的新代次才增加 |
| `runId` | Java 生成 UUID，不含个人信息 | 一个 task generation 对应一个外部 Runtime run；提交超时可按已知 ID 查询 |
| `attemptId/leaseEpoch` | Runtime | 同 run 的内部恢复/请求尝试，不生成第二份业务候选 |
| `inputRevision/ownerVersion/policyVersion/assetReleaseId` | Java | 输入水位、老师归属、规则和资产发布快照 |
| `caseId` | Java | 跨轮服务事项；一次运行可涉及多项，生成或发送不等于解决 |

## 2. 分开的状态机

Runtime 执行：`QUEUED → RUNNING → SUCCEEDED / FAILED / EXPIRED`；`QUEUED` 可直接 `CANCELLED/EXPIRED`；`RUNNING → CANCEL_REQUESTED → CANCELLED`。终态不可被迟到 worker 改写。取消与完成并发时以数据库 CAS 首次成功的终态决定；取消成功后不得再写 SUCCEEDED。

Java 回复任务：`CREATED → DISPATCH_PENDING → RUNNING → READY_FOR_REVIEW / NEEDS_INPUT / HANDOFF_REQUIRED / FAILED / EXPIRED`。非终结业务路径可因新消息/接管/策略撤回转 `STALE` 或 `CANCELLED`。Java 可先把任务 STALE，即使 Runtime 因远端调用未中断仍在运行。

映射：Runtime `SUCCEEDED` 仅表示合法结构结果已保存。其 disposition 为 `PROPOSE_REPLY` 时才可能映射 READY_FOR_REVIEW；`NEEDS_INPUT/HANDOFF` 分别映射相应业务状态。Java 的新鲜度/资格复核仍可拒绝该结果。

候选审核：`PENDING → APPROVED / REJECTED / INVALIDATED`。老师修改后是新内容版本，必须重新校验。APPROVED 不等于发送成功。

发送独立于 Runtime：逐消息记录 `NOT_REQUESTED / DISPATCHING / SENT / FAILED / UNKNOWN / CANCELLED`，批次可汇总 PARTIALLY_SENT。UNKNOWN 必须核对渠道回执，不能盲目重发整批；首期沿用 Java 发送实现，实际协议语义迁入时核查。

服务事项独立：`OPEN / DIAGNOSING / WAITING_STUDENT / WAITING_TEACHER / FOLLOWUP / RESOLVED / HANDED_OFF / CANCELLED` 为业务建议语义；实际枚举按迁入服务映射。解决需明确完成证据，模型不得通过输出覆盖 RESOLVED。

## 3. 连续消息与新鲜度

消息收集/静默期由 Java 管。此前 5 秒静默只作为可配置试验起点，未获真实会话验证；不能用于判断事项结束。本次不改变线上合并参数。

每次生成固定 `triggerMessageIds` 和 `inputRevision`。在 Runtime 完成入库、老师采用、实际发送前，Java 均检查当前代次、相关新消息、老师接管/归属、课程身份、权限与当前规则。新消息抵达或语义相关上下文改变，原候选默认失效；后续若设计安全合并，需要独立规则和案例。

多问题通过 `issues[]` 表达，每个备选方案都有 coverage。覆盖项指向实际 `replyMessageIds`，并标注 ANSWERED / CLARIFY / HANDOFF / DEFERRED；部分覆盖不能被整体“高置信度”掩盖。候选中的临时 issueId 只在本 run 内有效，关联 caseId 必须由 Java 验证。

## 4. 服务身份与任务授权

1. Java → Runtime：使用短期签名服务 JWT，固定 issuer/audience、允许算法和可信公钥；包括 tenantId/taskId/generation/runId，验证与请求一致。常驻配置只保存服务密钥或签名设施引用，不进入模型上下文。
2. Runtime → Java 申请 tool grant：以 Runtime 服务身份调用任务授权接口；Java 查询当前任务、generation、对象和允许的租户范围。服务身份不自动获得全租户读取权。
3. Java 发给 Runtime 的 tool grant 绑定租户、企业、任务、代次、学员、会话、允许工具、政策版本和有效期；默认最多 5 分钟且不超过任务 deadline。Runtime 内存持有，恢复时重新申请，不把 grant 写入 Mastra snapshot。
4. 每次工具访问 Java 验证 grant，并再次检查任务未失效、当前老师仍有权限、对象仍属于授权范围。模型只能传工具的业务参数。
5. 读取 run/event/cancel 也校验资源归属，不以知道 runId 当作权限。无权限或不存在的资源对外统一 404；细节仅进受限审计。

JWT 验证失败不自动退回共享 token。时钟偏差容忍建议 30 秒，但 deadline 到期不延长；需要双方时钟同步。密钥轮换使用 kid 和短期重叠，不在接口正文/Trace 中携带真实密钥。

## 5. Runtime 的隔离职责

- 每次运行新建 RequestContext；不把 tenant、模型配置、授权工具写进共享 Agent 对象的可变全局字段。
- 首期关闭 Mastra 自动长期记忆写入和跨会话语义回忆，用 Java 提供的受控事实/事项。短期记忆按 run 保存。
- 启用框架 memory 时：由已验证范围派生资源 ID，至少含 tenant/corp/student 的不透明映射；thread 绑定经验证会话。共享学员信息与老师私有备注分别授权，不能只按 teacherId 或 studentId 单独分键。
- framework 的服务端资源键在适用 API 路径配置；直接 SDK、自己写的路由和自有数据库查询仍须显式校验。不能假设设置 RequestContext 就自动过滤所有表。
- SQL、向量检索、缓存、Trace、导出和后台批任务均使用可信范围过滤；先过滤后检索/排名。资源列表与 aggregate 同样隔离。PG RLS 可加深防护，但不能以未实现的 RLS 代替应用检查。
- signed URL、grant、Authorization、模型 key、完整原始聊天默认不进日志。Trace 只存必要证据摘录与引用，按租户和角色查询；平台管理员跨租户操作需专门权限和审计。
- 媒体只接受 Java 解析授权后的 mediaRef；不让模型提供任意下载 URL，避免 SSRF 和访问凭证扩散。图片理解与图片生成权限分开。

## 6. 幂等与可靠投递

Java 在同一数据库事务写 ReplyTask 和 dispatch outbox，之后由后台 worker 投递。POST Runtime 使用 `Idempotency-Key=taskId:generation`，租户参与数据库唯一范围。

Runtime 唯一约束：`(tenantId,taskId,generation)` 及 runId。首次请求事务写运行账本和待执行 job，提交成功才返回 202。重复相同规范化请求返回现有快照；同幂等范围但 payload/runId 不同返回 409。规范化 hash 覆盖业务 body，忽略 JSON 对象 key 顺序、保留数组顺序，不包括变化的认证 header。

POST 网络超时：Java 用预先分配 runId 查询；404 后使用原 key/body 重投。不得仅因超时创建新的 generation。Java 投递可做有界退避，达到任务 deadline 则关闭任务；所有重投都命中相同运行账本。

Runtime scheduler 用数据库 lease 领取 job，写入递增 leaseEpoch。状态、事件、预算和结果写入都带有效 epoch CAS；失去 lease 的旧 worker 停止后续工具/模型请求，迟到结果无法提交。框架 snapshot 的 fencing 能力按锁定 adapter 验证，应用终态保护不能省略。

Java 读取快照并在本地事务保存候选、状态、已消费 event sequence；重复处理不创建第二份候选。唯一业务结果键为 `(tenantId,taskId,generation,candidateId)`。Runtime 终态和最终结果在同一应用事务保存，事件与快照一致；无结果的 SUCCEEDED 属于一致性错误。

## 7. 重启、取消与结果重取

- 进程退出前停止领取任务，发送取消信号并限时 drain；不依赖仅驻内存的 Promise。
- 重启扫描未终结账本与过期 lease：有可验证 checkpoint 时恢复；没有时在同一 run 内重跑只读步骤，标记新 attempt，所有调用继续消耗原 run 的累计预算。
- Mastra snapshot 与应用账本不能假定原子提交。恢复器先看应用终态，再核对 snapshot：终态已提交不重跑；快照已完成而账本未完成则重建结果；无法证明完成时重跑受限步骤或 FAILED，禁止伪造成功。
- 特定框架的自动恢复设置与方法必须在锁定版本实测；“配置了数据库”不等于投递/重启恢复已通过。
- Java 把取消请求和原因持久化，再向 Runtime 取消；取消为尽力中断。Provider 不支持 abort 时仍可能计费，结果丢弃，实际用量保持可核对。
- Java 始终读取持久化快照与有序事件；事件分页/暂时断网不丢终态。事件过期返回 410，读取快照校准，不靠浏览器存储恢复。
- run 已终结后 cancel 返回原终态；终态不可反转。Java 即使取消未送达，也拒绝迟到或过时代次结果。

## 8. 配额与首期执行预算

Java 决定租户/老师配额并按 request/run 预留；Runtime 只接受不高于本地部署硬上限的 limits，额度不足时拒绝排队。Java 多实例 admission 必须用共享事务/原子计数，不能每个进程独立限流。

首期可调建议（尚未性能验收）：从 Java 创建任务起总 deadline 60 秒；单次工具不超过 5 秒且不越总 deadline；每 run 模型尝试最多 6 次、工具调用最多 8 次（含确定性 context 加载）、输出 token 预算最多 6000、同一会话只允许一个有效 generation 执行。最终值需随试用调整并版本化。

Runtime 持久化原子记录调用预留/开始/完成，重试、修订和恢复均计入同一总额。SDK 的隐藏自动重试关闭，由一层预算控制器管理；最多一次输出修订。鉴权/权限失败不重试；429/可恢复 5xx 可在总限额内有界退避。传输结果未知的请求记为 UNKNOWN，不当成零费用。

Java 用量结算按 runId + 调用账本去重；Runtime 只返回测量值，不能修改商业计费规则。预算截止后因迟到 provider 回执补充 usage 可增加 usageRevision，不能改写终态内容。未知用量继续标记 UNKNOWN/待核对，不自动算作零。

模型接入遵守当前 ai-relay：默认项目文本路由 PackyAPI，KIE 作为规则内备用；具体模型、上下文、结构化输出和工具协议须用锁定适配器实测。Evolink 不进入文本链路。被停用服务不自动恢复。首期没有图片/视频生成工具；未来增加外部图片/视频生成须遵守用户的用途/平台模型/费用/次数/重试授权规则。用户已要求生成图片时，会话内置 image_gen 按2026-11-02规则可直接执行有界生成/编辑，不因内置工具未披露单价阻塞，也不自动回退外部 API；本 Runtime 的服务端外部模型调用不属于内置通道。

Java 按租户权益选择版本化 `modelPolicyId`；Runtime 只接受部署允许清单中已配置的策略，不接受前端/模型传入 provider、baseURL 或密钥。策略解析后固定本 run 的主模型、允许备用与版本，不能恢复时静默改路由；结果回显策略 ID，用量记录实际模型。模型 key 留在 Runtime 的服务端 secret 配置或密钥管理设施，Java 只管理引用与授权；如采用租户独立 key，也必须按可信租户解析，禁止在共享实例上改全局 key。具体 provider 可用性和费用在恢复接入后核对。

## 9. 保留、删除与配置

候选、事项、审计按 Java 的业务保留规则管理；Runtime 的敏感输入/摘录默认建议保留不超过 7 天，技术 Trace 建议 30 天，均为待公司数据政策确认的初始配置。运行幂等 tombstone 至少覆盖最大投递重试窗口、恢复窗口与 Java 对账窗口；内容删除后仍可保留无原文的幂等标记，不能因 TTL 删除而重执行旧任务。

删除请求由 Java 编排，覆盖 Runtime memory/snapshot/cache/trace/eval 数据集与备份到期策略，保留合规所需审计的脱敏引用。正式生产启用前确认访问人员、保存周期和删除流程；本轮没有复制真实数据。
