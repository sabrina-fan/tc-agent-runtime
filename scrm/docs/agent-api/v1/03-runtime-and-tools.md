# Runtime控制面与Java业务工具

本版接口独立定义，不沿用Java AI的任务、策略、Prompt或评分协议。以下仍为设计，工具名称表达能力，不要求Java采用同名类或旧HTTP路径。

## 职责

| AI Runtime拥有 | Java提供的底层能力 |
| --- | --- |
| 两Agent API、AI线程/运行、上下文裁剪和未决事项 | 业务会话消息、学员/老师关系、课程/课表/学习记录查询 |
| 知识索引/检索编排、媒体理解、模型路由、Prompt与评审 | 正式业务内容/素材元信息及版本、资源授权和受控签发 |
| 候选构建、检查、编辑版本、老师预览和AI执行策略 | 目标账号解析、文字/图片/视频等实际发送、业务回执查询 |
| 幂等请求、AI预算/状态、取消、新输入失效和发送编排账本 | 每次查询/发送的真实业务权限、资源权益和底层发送去重支持 |

登录/网关可继续复用现有平台。Runtime根据可信认证解析tenant和actor，Java工具再验证业务范围；前端、Prompt和模型都不能自报身份赋权。两边协同校验不意味着把AI控制面交回旧Java AI体系。

## 最小工具集合

| 能力名（建议） | 输入意图 | 工具结果应说明 |
| --- | --- | --- |
| students.get_profile | 查询当前授权学员资料 | 已知字段、来源/版本/时点及不可用字段 |
| students.get_learning_facts | 查询观看、作业等学习事实 | 具体事件/指标及其含义，不把观看转成掌握 |
| courses.get_schedule | 指定营期/学员/日期的课表 | 真实安排与业务时区；不以模板替代已排课程 |
| conversations.get_messages | 读取当前范围内消息/最新业务版本 | 发送者、消息类型、原ID、媒体就绪状态和时间 |
| assets.search / get_metadata | 找适用且允许的现有素材 | ID、版本、内容索引/证据、受众、课程、可用交付方式 |
| assets.resolve_preview / resolve_delivery | 校验指定资源用于预览/发给该学员 | 是否允许、交付方式、临时地址/令牌与有效期；不把后台预览权限当学员权益 |
| messages.send | 按已冻结方案发送一条有类型的消息 | 业务发送ID、受理/失败/未知，不虚报送达 |
| messages.get_delivery_status | 对账已有发送 | 可证实的回执或仍未知，不重新生成发送 |

工具调用主体和接收对象由Runtime的当前运行/执行记录绑定，不能把模型写出的studentId当新授权。传给模型的是最小业务结果和资源引用；底层身份票据、签名URL和发送凭证不进入Prompt。Java的具体接口只需满足能力合同，逐项适配即可。

## 创建、幂等、状态

- 创建Run、修订方案、创建发送任务均要求Idempotency-Key，按tenant/actor/操作隔离。相同key和同载荷返回原对象；同key不同载荷返回409，不重新耗费模型调用或重复发送。
- Run执行状态：queued → running → succeeded/failed/cancelled/superseded/expired；cancel_requested是停止中的状态。业务结果在result.outcome中另表达，succeeded不等于已发送或学员问题已解决。
- 终态result不可变。老师编辑候选由独立候选账本增加planRevision，返回新hash和检查结论，不回写一份偷偷变化的生成快照。
- 不同学生/会话不能复用冲突thread上下文。新消息、媒体补充、归属/权限/资源变化使旧inputRevision失效；发送前重新查询业务版本，不假设生成时的权限永久有效。
- 业务资料缺失以unknowns/missingInformation表达；权限失败不伪装成空资料。输入格式400，身份401，操作禁止403，不可见对象404，版本/幂等/上下文冲突409，能力不可用422，限流429，依赖异常503。

## SSE

SSE事件使用AI服务自己的RunEvent，而非Mastra原生chunk。`id`为sequence，重连用Last-Event-ID，按(runId, sequence)去重；过期游标410时重新读取快照。终态事件提示读取GET快照，结果不另维护两份可漂移正文。

支持run.created/run.started/context.ready/retrieval.completed/answer.delta/run.completed/run.failed/run.cancelled/run.superseded。answer.delta只供老师助手，provisional必须为true；不是事实认证或可发送内容。

## 资源预览与方案发送

预览接口只解析本轮sources/resources集合内的资源版本，返回短效previewUrl给获授权UI。生成请求、模型输出及候选中没有任意URL；预览URL不能直接当发送URL，也不能当长期资源标识。

发送请求只有：candidateId、planRevision、planHash、expectedInputRevision。接收对象、消息正文和素材版本从服务端记录取得，不接受另传targetId或任意正文绕过审核。

1. 检查当前调用者、AI执行模式、方案版本/hash、输入新鲜度、每条资源的权限和已冻结deliveryMode；整套先预检，失败不启动。
2. 老师明确操作默认创建发送；自动模式只由预先配置并获授权的AI服务策略发起，不能由请求里的autoSend=true或Prompt决定。助手不持有发送能力。
3. 按messages顺序调用Java，每条用稳定的业务幂等键并保存独立状态。通道原生支持及底层去重/回执能力接入时单独核验，不宣称exactly-once。
4. 文字/图片/视频/文件/链接根据既定类型和交付方式适配。不能删除不可用素材继续发送依赖它的指示，也不能把受控链接自动换成裸文件；方式变化需要新版本。
5. 明确失败、UNKNOWN、新输入或老师停止时暂停未发送部分。已经发送的内容不能回滚；UNKNOWN先查询已有发送，不盲目重发。
6. accepted是通道受理，delivered要求实际送达证据。部分已受理、部分失败/取消为partially_sent；存在未决未知结果用unknown。取消Run不自动撤回Delivery，Delivery有独立取消入口。

## 版本与可观察性

记录runId/threadId、inputRevision、证据和资源版本、实际模型/路由、Prompt/工作流版本、用量、耗时、检查问题、编辑版本及逐消息发送事实。模型评分不等于概率，老师采用不等于发出/送达，业务数据缺失不写成0。

Source.asOf为来源所能确认的时点，未知则null；Runtime的读取时间不能伪造成业务记录更新时间。sources/资源元数据由本轮工具结果构造；模型引用ID存在只是结构要求，语义支持仍需评审和业务验收。

本版静态验证只检查Schema及可确定的跨字段约束。真实认证/隔离、检索质量、时间/事实、资源能力、并发取消、幂等、SSE重连和发送回执均需后续实现与联调。
