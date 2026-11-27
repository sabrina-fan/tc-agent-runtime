# tc-cloud源码评估

2026-11-02已重新fetch；原`tc-cloud/main@49f0dd4dc`未切换。只读审查树`<workspaces>/tongchong/.reviews/tc-cloud-reply-redesign-20261102`最终固定在`release/prod@d3b61c112d28486aba575ec9b23675656f720c68`。同时核对`scrm3@2a3fa96377c91e59d58662ab9541b6f8b9bd03cb`，下列AI核心文件内容一致。具体Git blob及存在性见source-review.json。

未读取线上Prompt绑定/配置/部署SHA，未调用业务接口或模型、启动tc-cloud、运行后端测试或发送消息。因此以下是当前源码结论，不能声称线上已复现。

## 已经做对、应保留的部分

- 生成数量已在代码校验，不是只靠Prompt：`AiCustomerServiceStructuredOutputParser.java:39`比较expectedCount；非空校验在48行。
- 批量评分按序号恢复、检查漏评/重复/错位：同文件70行起。迁移时改稳定candidateId，保留严格对应关系。
- 已有预算、有界重试、Outbox/Inbox、版本/归属和发送前校验，不能因迁移Mastra而丢失。
- 自动发送区分ACCEPTED、FAILED、UNKNOWN；采用留痕与实际发送不是同一个操作。

## 本轮重点问题

| 编号 | 可核查代码 | 实际约束与影响 |
| --- | --- | --- |
| R1 | `AiCustomerServiceInferenceServiceImpl.java:193`；`AiCustomerServiceCandidateDTO.java:18`；parser:244 | `List<String>`→`content:String`，不能表达一套候选内的有序图文视频消息、逐消息引用与结果 |
| R2 | `WecomAiMessageSupport.java:66`；`WecomAiConversationContextService.java:77`；`WecomAiFreshnessGuard.java:141` | 三处均只纳入text/voice；纯图无法正常进入此AI入口，补图/老师发图也可能不能使旧文字发送计划失效，属静态风险 |
| R3 | `WecomAiContentPolicy.java:13–23`；`AiWecomAutoSendWorker.java:151–155` | 内容门禁拒绝所有URL；发送明确只构造一条text。Prompt追加图片/视频URL既不等于媒体消息，也可能被拦截 |
| R4 | inference:119–150；`AiRagQaMapper.java:91–121` | 单意图阈值和精确匹配位于QA前；QA按标签/阶段筛选，按sort/更新时间截断，并非以本轮问题做语义排名。多问题和错误标签会影响证据可达性 |
| R5 | inference:371–417、264–289 | 生成payload有contextMessages、qaItems、documentItems，但没有显式stageCode；评分payload有stageCode和批量candidates。用户贴出的单candidate、只认QA的模板与代码契约有差异；代码还会拼接批量输出协议，存在多处规则真源 |
| R6 | inference:176–177 | QA和文档都空时直接QA_NOT_FOUND，生成Prompt根本不会运行；仅在Prompt加“缺资料请澄清”无法改变这条分支 |
| R7 | inference:207–223；invoker:153–169 | 候选主要按confidence阈值筛选；敏感词为大小写敏感子串匹配，任一回复命中可使整批退出。应分清硬性禁止、语境风险、单候选隔离与质量评分 |
| R8 | `WecomAiSidebarService.java:190–239` | 编辑采用只接收finalContent文本，写采用日志但不调用发送。多媒体方案需要完整消息序列/版本/资源引用的编辑及审核；采用不能计成已送达 |
| R9 | `AiManualQuestionService.java:32–41、80–110` | 当前手动问答是本次问题＋跨启用库检索的内部问答，不读取学员和最近对话，也不具备新的“老师助手”所需学员查询工具 |
| R10 | inference:92；context:62–74 | 此处存在固定tenant=1及历史空tenant兼容；不能直接作为新Runtime多租户授权实现复制。Java门面需以可信任务/教师/学员范围重新约束 |

代码根目录均为上面的prod审查树；可直接打开下列入口：

- [推理编排](<workspaces>/tongchong/.reviews/tc-cloud-reply-redesign-20261102/tongchong-module-ai/tongchong-module-ai-server/src/main/java/cn/iocoder/tongchong/module/ai/service/customerservice/AiCustomerServiceInferenceServiceImpl.java:91)
- [输出解析](<workspaces>/tongchong/.reviews/tc-cloud-reply-redesign-20261102/tongchong-module-ai/tongchong-module-ai-server/src/main/java/cn/iocoder/tongchong/module/ai/service/customerservice/AiCustomerServiceStructuredOutputParser.java:39)
- [URL门禁](<workspaces>/tongchong/.reviews/tc-cloud-reply-redesign-20261102/tongchong-module-wecom/tongchong-module-wecom-server/src/main/java/cn/iocoder/tongchong/module/wecom/service/wecom/ai/runtime/WecomAiContentPolicy.java:13)
- [文本发送](<workspaces>/tongchong/.reviews/tc-cloud-reply-redesign-20261102/tongchong-module-ai/tongchong-module-ai-server/src/main/java/cn/iocoder/tongchong/module/ai/mq/consumer/AiWecomAutoSendWorker.java:151)

## 可复用能力及分支边界

1. **通道SDK**：`QiweibaoMessage.java`已提供text:52、picture:79、video:101、file:112、link:125。可以复用工厂，不能据此断言当前账号/客户端真实发送兼容；URL需通道可访问，文件限制、回执和原生视频兼容还需验证。
2. **scrm3素材体系**：`ContentMaterialDO`含类型、fileId/mediaId、revision/configVersion/resourceVersion；`ContentMaterialAccessService`区分读取/选材/预览；`StudentMaterialPreviewAccess.java:32`会校验会员身份、租户、课时引用与学习权益，`StudentMaterialDeliveryPort.java:22`签发受控预览；不应重建一套无权限的素材库。
3. **不能直接搬预览服务**：上述服务依赖当前HTTP会员/教师身份。AI服务间任务不能伪装会员或直接调用管理预览绕过校验，需要Java明确提供受限的“为该学员选择并解析资源”门面。水印、权益、有效期和下载策略保持生效。
4. **prod并无该素材目录**：本次prod快照的课程模板已有有序materials/videos/courseLinks及文件属性，但这不等于scrm3的受控素材体系已合入或AI已检索到。需要选择迁入来源与对应版本。
5. **前端证据缺口**：本机admin为`feature/course-template-prototype@0f3e8c419`，有他人的Login.vue改动。未定位实际部署的企微侧栏候选渲染器；本次只确认后端文本契约，不推断线上前端兼容性。

素材链接可在现有`scrm3@a2bdf8dba`审查树查看；版本证据已核对其素材文件与本次最新scrm3 blob一致：
[学员资源授权](<workspaces>/tongchong/.reviews/tc-cloud-ai-flow-20261102/tongchong-module-user/tongchong-module-user-server/src/main/java/cn/iocoder/tongchong/module/user/service/scrm/contentmaterial/StudentMaterialPreviewAccess.java:32)、[受控签发](<workspaces>/tongchong/.reviews/tc-cloud-ai-flow-20261102/tongchong-module-user/tongchong-module-user-server/src/main/java/cn/iocoder/tongchong/module/user/service/scrm/contentmaterial/StudentMaterialDeliveryPort.java:22)。
