# 本轮验证记录

日期：2026-11-09，Asia/Shanghai。分支feature/company-context，基准为公司已发布源码快照5bec609e，改动未提交。

| 检查 | 结果与范围 |
| --- | --- |
| 类型 | `pnpm --dir scrm/runtime typecheck`通过。 |
| 原有回归 | `pnpm --dir scrm/runtime test`，35项通过，0失败/跳过；使用真实Mastra/本地HTTP及外层模型模拟，不是真实模型效果评测。 |
| 格式与Lint | 修改的agent-profiles.ts、qa.test.ts通过Oxfmt与Oxlint；格式调整没有改变逻辑。 |
| 组合内容 | 两个Agent的完整提示词逐字等于原公司基线组合加一次公司背景模块；版本与SHA256均更新，maxSteps不变。 |
| 来源 | 46/46素材SHA256重新读取原件匹配；42图片、4视频，无字节完全相同项，内容近似/重复已在清单注明。 |
| 文档 | 公司资料目录中的相对链接均可解析，私有素材清单可解析；`git diff --check`通过。 |
| 模型/业务 | 本轮0次真实模型调用，无模型评分或业务通过率。验收场景为待执行要求，未声称通过。 |
| 运行环境 | 未启动候选服务、未占用新端口、未切换常驻12082/12083、未推送或部署。 |

| Agent | 组合版本 | 组合SHA256 |
| --- | --- | --- |
| teacher-twin | teacher-twin-v0.10-company-context | e8cf9f435b177028c9795326462d4b473b8325f015ee75c6dd7b14eae9c0da99 |
| teacher-assistant | teacher-assistant-v0.7-company-context | 5fdfb0a37a6d060e26bc68a6268871c8cee2f9042e8af2ebc28eb71cbbc1acc3 |

组合核对结果随原始素材证据归档。
