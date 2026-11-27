# 回复方案、审核与执行协议草案

状态：供评审的v0.2草案，尚未替换v0.1 OpenAPI或Java DTO。以下字段不是已实现接口。

## 四个数量不能混用

| 数量 | 含义 | 校验 |
| --- | --- | --- |
| requestedCandidateCount | 本次请求生成的备选方案数，沿用当前1或3 | 原始生成必须恰好相等，不能静默截断、复制凑数 |
| qualifiedCandidates | 硬校验/质量检查后可用方案 | 可以少于请求数或为0，标记过滤原因；不能降低标准凑满3套 |
| selectedCandidate | 老师或明确策略选定的一套方案 | 每次采用一套，不能把所有备选当连续消息 |
| messages / sendResults | 方案里的有序消息及其真实执行结果 | 每条独立追踪，部分失败不能伪装整套成功 |

## 输入快照由Java/Runtime装配

```text
TaskContext
  trustedScope: tenant、teacher、student、conversation、course/camp、audience
  versions: inputRevision、ownerVersion、policyVersion、assetReleaseId
  turn: triggerMessageIds、latestQuestion、sourceMessages、pendingIssues
  learnerFacts: 授权业务事实及来源、时间、未知字段
  observations: 学员自述、媒体识别/转写结果、情绪线索及原消息ID
  evidence: QA、文档、课程方法、政策、课表及其id/version/适用范围
  eligibleAssets: 已授权素材ID/version/type、摘要/内容证据、可用状态与交付方式
  constraints: requestedCandidateCount、消息/字数上限、截止、允许工具和资源范围
```

可信身份和范围不由模型填写。订单、课程安排与学习进度不能从聊天或阶段猜测；业务事实过期或互相冲突时返回缺口。素材仅有标题时只能支撑有限的推荐判断，不支撑视频内具体步骤/时间戳等断言。

## 生成结果

```json
{
  "schemaVersion": "reply-plan.v0.2-draft",
  "candidates": [{
    "candidateId": "c1",
    "messages": [
      {"messageId":"c1-m1","type":"text","text":"做了几次还卡住，咱们先把这一步拆小一点。","evidenceIds":[]},
      {"messageId":"c1-m2","type":"video","assetRef":{"assetId":"demo-card-video","version":"3"},"evidenceIds":["e-video"]},
      {"messageId":"c1-m3","type":"text","text":"先写一句今天的生活观察，再配一张相关图片。你先把这一句写出来就好。","evidenceIds":["e-method"]}
    ],
    "coverage":[{"issueId":"issue-method","status":"answered","messageIds":["c1-m2","c1-m3"]}]
  }]
}
```

这是构造例子，`demo-*`素材并非真实可发送资源，方法事实也仅为演示。它是**一套候选、三条消息**，不是三套候选。

| 字段 | 草案约束 |
| --- | --- |
| candidates | 按请求准确生成1/3套；candidateId在结果内唯一 |
| messages | 数组顺序就是拟发送顺序，messageId在结果内唯一；建议首期每套最多6条，其中短文本通常2–4条，实际限制由Java策略给定并回放确认 |
| type=text | 仅text、messageId、evidenceIds、type；正文不混入内部解释，不自写素材URL |
| type=image/video/file/link | 使用assetRef，不让模型写实际URL或通道参数；可见标题来自受控素材元信息，内部引用不直接发学员 |
| assetRef | assetId和version必须精确来自本轮eligibleAssets，并与消息类型及可用交付方式一致 |
| evidenceIds | 必须来自本轮证据集；成员存在只证明引用合法，是否真正支持该断言还需评审 |
| coverage | 每个本轮问题事项必须有处置：answered / clarified / deferred / handoff；关联当前方案的真实messageIds。不能把clarified当问题已经解决 |

对无证据问题，可生成适当的澄清方案；不应因为知识为空就直接要求生成事实答案。没有任何安全可用方案时，工作流返回受控失败/转老师，不通过补假话满足数量。禁用的资源不能只删掉后就沿用原来的“你看这个视频”文本，必须重新检查整套可理解性与覆盖。

## 评审输出是内部对象

建议按candidateId返回`verdict=pass/revise/needs_context/block`、`issues`和简短理由；每项问题包含`code/severity/messageIds/evidenceIds`。可保留qualityScore用于比较和人工校准，不能把模型自报分数当概率或授权。

- 代码硬校验：JSON/Schema、候选数、ID唯一与引用、资源版本与类型、字数、协议外字段、被禁止内容。
- 独立内容评审：事实是否被证据支持、条件是否完整、多个问题是否覆盖、资源能否解决当前卡点、情绪/语气、未经支持的承诺。
- Java业务校验：教师与学员范围、资源权益/撤回/有效期、课程/归属/会话版本、目标账号、通道能力。
- `pass`只表示当前质量评审通过，后续仍需业务校验与当前模式要求的老师确认。适当澄清也可pass，但coverage必须是clarified。

结构合法不等于事实正确，引用ID存在不等于引用有据，评分高不等于可发送。候选间的表达差异做整批评审或人工抽查，不能只靠字符串去重证明语义差异。

## 从方案到实际执行

1. Java在审核前解析资源可用交付方式，得到可预览的执行方案。例如视频可能允许原生视频，也可能只允许受控播放页；不能把水印/禁止下载资源自动换成裸视频文件。
2. 老师预览整套内容和消息顺序，可以改文字、调整/删除素材；每次编辑形成新planRevision，重新校验内容、资源与事项覆盖。不能继续沿用修改前的审核结论。
3. 批准绑定`candidateId + planRevision + 内容摘要 + 资源ID/版本 + 当前授权/输入版本`；临时地址由Java发送时签发，不进入Prompt、模型产出、长期审计或可公开日志。
4. 发送前完成整套资源预检，按序执行。为每条消息分配稳定发送键；新消息/补图/老师回复使输入版本变化时，取消尚未发送部分。
5. 分开记录未发送、请求中、通道受理、明确失败、结果未知、可证实的送达/存档；UNKNOWN停止后续并对账，不盲目重发。已发文本不能回滚，部分发送保留事实并通知老师处理。
6. 不假设SDK批量发送具有事务性、逐条回执或幂等能力；接通前实际核验。ACCEPTED不等于送达，“采用”与“真正发出”分开统计。

旧content接口只能接收明确的纯文本兼容方案。含资源时不允许静默降级丢弃图片/视频；如业务明确允许改发受控链接，须先生成并展示新的执行方案。

## 老师助手单独设计

助手不默认生成candidateCount套学员回复。它输出供老师使用的摘要、事实来源、未知项及下一步；需要代拟时才另附对外候选，内部分析与学员可见messages严格分开。现有手动知识问答可以复用身份校验与文档检索，学员/课表/进度查询需新增或适配受控Java工具。
