# 老师AI助手：入参与出参

入口：`POST /api/ai/v1/agents/teacher-assistant/runs`。回答对象是老师，默认只查询和整理信息。一般课程问题不强制选择学员，个体问题有必要上下文才查询。

## 入参

```json
{
  "context":{"studentId":"stu_demo_001","courseId":"course_demo_01"},
  "input":{
    "type":"message",
    "parts":[{"type":"text","text":"帮我快速看一下这位学员的学习进度、当前卡点和跟进重点。"}]
  },
  "options":{"verbosity":"concise","modelRouteId":"bailian-qwen-max"}
}
```

以上是构造样例。身份来自Bearer；首次threadId可省略。`input`也可使用同一套媒体parts或业务消息引用；后者须有conversationRef。Runtime自己决定需要查哪些已授权业务事实/知识，不让前端传查询SQL、工具列表或预设意图。

- context可省略，例如“文字卡片法的教学目标是什么”；只有需要确定某学员/课程而信息不足时才澄清。
- verbosity默认concise，目标是快速理解；detailed只放宽展示深度，不改变证据/权限标准。
- 老师明确需要学员话术时可传`options.draftReply.candidateCount=1/3`。自然语言明确要求代拟且未传数量时，默认1套。单纯查询不附带学员回复。
- 助手线程与企微聊天分离，绑定当前老师和已选上下文。切换选中学员应新开线程；不能将上一学员的摘要混入下一学员回答。

## 出参

同样以RunAck→GET/SSE取得最终结果。[完整响应](./examples/teacher-assistant.response.json)的核心结构为：

```text
result
  audience: teacher
  outcome: answered / partial / clarification / human_required
  answer
    summary: 给老师的简短结论
    facts[]: label、value、unit、sourceIds
    observations[]: 有依据的谨慎观察，certainty=tentative
    unknowns[]: 目前缺少的业务事实/证据
    recommendations[]: 可考虑的跟进建议，不表示已执行
  studentReplyDraft: null或{twinRunId, candidateIds}
  sources、resources
```

例如工具仅返回购买8节、观看2节、第2节作业未提交，摘要应写这些已知事实；“是否掌握”“未交原因”放unknowns。不能改写为“学到第2节”“因为方法没学会所以没交”“即将流失”。

facts只能来自授权业务结果或已发布知识；自述、聊天片段与媒体识别放observations并保留来源和不确定性。建议可以是“查看具体操作卡点”，但不能伪造已通知、已提交、已改权益等状态。

## 代拟与发送

代拟复用数字分身能力，结果通过`twinRunId + candidateIds`引用同一份候选，不复制成第二套正文协议。调用方读取该TwinRun即可预览其messages、来源与版本。

代拟输入从老师明确的对外需求及选中学员/会话重新装配；不把助手的内部分析、学生画像或老师本人的提问伪装成学员原话。对象或诉求不明确时先向老师澄清。

助手自己的summary/facts/observations/recommendations始终面向老师。它不因附带代拟就调用发送、退款或改权益工具；实际发送仍使用数字分身方案的执行接口。没有明确代拟诉求时studentReplyDraft为null。

## 实时显示

助手可通过SSE发`answer.delta`，但必须标记provisional=true。老师可看到生成过程，最终结构化facts和来源以GET快照为准；流式文字不具有业务事实认证或发送资格。数字分身不把未检查文本当作可发送候选流出。
